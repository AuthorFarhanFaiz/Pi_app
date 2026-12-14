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
  consumeMfaRecoveryCodeAsync,
  countRemainingRecoveryCodes,
  decryptMfaSecretAsync,
  generateId,
  generateOpaqueToken,
  hmacSha256HexAsync,
  isMissingSchemaError,
  sha256HexAsync,
  timingSafeStringEqualAsync,
  uint8ArrayToBase64,
  verifyTotpCodeWithStepAsync,
} from '../crypto.ts';
import {
  buildAuditInsertStatement,
  createRateLimiter,
  generateSessionCsrfTokenAsync,
  getClientIp,
  isEmbeddedWebViewRequest,
  logStructured,
  requireAuth,
  setSessionCookie,
  writeAuditLog,
} from '../security.ts';
import type { WorkerEnv, WorkerVariables } from '../types.ts';

function parseSqliteUtcMs(ts: string | null | undefined): number {
  if (!ts) return NaN;
  if (ts.includes('T')) return new Date(ts).getTime();
  return new Date(`${ts.replace(' ', 'T')}Z`).getTime();
}

function safeParseTransports(raw: string | null | undefined): AuthenticatorTransport[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed.filter((t) => typeof t === 'string') as AuthenticatorTransport[]) : [];
  } catch {
    return [];
  }
}

function isHostCompatibleWithRpId(hostname: string, rpId: string): boolean {
  const h = hostname.toLowerCase();
  const r = rpId.toLowerCase();
  return h === r || h.endsWith(`.${r}`);
}

function resolveWebAuthnContext(
  headers: Headers,
  url: string,
  env: Partial<WorkerEnv>,
  runtimeCfg: { isProduction: boolean; allowedOrigins: string[]; webauthnOrigin: string | null; webauthnRpId: string | null }
): { rpName: string; rpID: string; primaryOrigin: string; expectedOrigins: string[] } {
  const rpName = 'PI TRADE CONNECT';
  const originHeader = (headers.get('origin') || '').trim();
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
  const proto = forwardedProto || parsedReqUrl?.protocol.replace(':', '') || 'https';
  const fallbackRequestOrigin = `${proto}://${host}`;

  const allowedSet = new Set<string>();
  for (const o of runtimeCfg.allowedOrigins || []) {
    if (o) allowedSet.add(o);
  }
  const envOrigin = typeof env.WEBAUTHN_ORIGIN === 'string' ? env.WEBAUTHN_ORIGIN.trim() : '';
  const envAppUrl = typeof env.APP_URL === 'string' ? env.APP_URL.trim() : '';
  if (envOrigin) allowedSet.add(envOrigin);
  if (envAppUrl) allowedSet.add(envAppUrl);
  if (runtimeCfg.webauthnOrigin) allowedSet.add(runtimeCfg.webauthnOrigin);
  if (!runtimeCfg.isProduction) {
    if (originHeader) allowedSet.add(originHeader);
    allowedSet.add(fallbackRequestOrigin);
  }

  let primaryOrigin = envOrigin || runtimeCfg.webauthnOrigin || fallbackRequestOrigin;
  if (originHeader && allowedSet.has(originHeader)) {
    primaryOrigin = originHeader;
  } else if (!envOrigin && fallbackRequestOrigin && allowedSet.has(fallbackRequestOrigin)) {
    primaryOrigin = fallbackRequestOrigin;
  }

  let primaryHostname = host.split(':')[0] || 'localhost';
  try {
    primaryHostname = new URL(primaryOrigin).hostname;
  } catch {
    // Keep host fallback
  }

  const configuredRpId =
    (typeof env.WEBAUTHN_RP_ID === 'string' && env.WEBAUTHN_RP_ID.trim()) ||
    runtimeCfg.webauthnRpId ||
    '';

  const rpID =
    configuredRpId && isHostCompatibleWithRpId(primaryHostname, configuredRpId)
      ? configuredRpId
      : primaryHostname;

  const expectedOrigins = Array.from(new Set([primaryOrigin, ...allowedSet].filter(Boolean)));
  return { rpName, rpID, primaryOrigin, expectedOrigins };
}

function getWebAuthnCredentialId(raw: Record<string, unknown>): string {
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (id) return id;
  const rawId = typeof raw.rawId === 'string' ? raw.rawId.trim() : '';
  return rawId;
}

async function createPasskeyMfaPendingTokenAsync(
  userId: string,
  credId: string,
  sessionSecret: string
): Promise<string> {
  const nonce = generateOpaqueToken(16);
  const exp = Math.floor(Date.now() / 1000) + 300;
  const payload = `${userId}.${credId}.${exp}.${nonce}`;
  const sig = await hmacSha256HexAsync(sessionSecret, `pmfa:${payload}`);
  return `${payload}.${sig}`;
}

async function verifyPasskeyMfaPendingTokenAsync(
  token: string,
  sessionSecret: string
): Promise<{ valid: boolean; userId?: string; credId?: string }> {
  const parts = token.split('.');
  if (parts.length !== 5) return { valid: false };
  const [userId, credId, expRaw, nonce, sig] = parts;
  const exp = Number(expRaw);
  if (!userId || !credId || !nonce || !sig || !Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) {
    return { valid: false };
  }
  const expectedSig = await hmacSha256HexAsync(sessionSecret, `pmfa:${userId}.${credId}.${expRaw}.${nonce}`);
  if (!(await timingSafeStringEqualAsync(sig, expectedSig))) {
    return { valid: false };
  }
  return { valid: true, userId, credId };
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
        const verifiedMs = new Date(`${sess.webauthn_verified_at.replace(' ', 'T')}Z`).getTime();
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
    try {
      const cfg = c.get('runtimeConfig');
      if (cfg.isProduction && !cfg.securitySecretsReady) {
        return c.json(
          { error: 'SECURITY_CONFIGURATION_INCOMPLETE', message: 'Server security secrets are incomplete.' },
          503
        );
      }
      const db = c.env.DB;
      const auth = c.get('auth')!;
      const existingRes = await db
        .prepare('SELECT credential_id, transports_json FROM webauthn_credentials WHERE user_id = ?')
        .bind(auth.userId)
        .all<{ credential_id: string; transports_json: string }>();

      const { rpName, rpID, primaryOrigin } = resolveWebAuthnContext(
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
        userID: new Uint8Array(
          userIdBytes.buffer.slice(userIdBytes.byteOffset, userIdBytes.byteOffset + userIdBytes.byteLength)
        ) as Uint8Array<ArrayBuffer>,
        userDisplayName: auth.fullName,
        attestationType: 'none',
        excludeCredentials: (existingRes.results || []).map((cr) => ({
          id: cr.credential_id,
          transports: safeParseTransports(cr.transports_json),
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
        .bind(challengeId, auth.userId, options.challenge, rpID, primaryOrigin)
        .run();

      return c.json({ challengeId, options });
    } catch (err) {
      return c.json(
        {
          error: 'WEBAUTHN_OPTIONS_ERROR',
          message: err instanceof Error ? err.message : 'Unable to prepare biometric passkey registration options.',
        },
        400
      );
    }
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

    const credIdInput = getWebAuthnCredentialId(parsed.data.response);
    if (!credIdInput) {
      return c.json(
        {
          error: 'INVALID_WEBAUTHN_RESPONSE',
          message: 'Passkey registration response was incomplete. Please try enrolling again.',
        },
        400
      );
    }

    const cfg = c.get('runtimeConfig');
    if (cfg.isProduction && !cfg.securitySecretsReady) {
      return c.json(
        { error: 'SECURITY_CONFIGURATION_INCOMPLETE', message: 'Server security secrets are incomplete.' },
        503
      );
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

    const ctx = resolveWebAuthnContext(c.req.raw.headers, c.req.url, c.env, c.get('runtimeConfig'));
    const allowedOriginsForCheck = Array.from(new Set([chal.expected_origin, ...ctx.expectedOrigins]));

    try {
      const verification = await verifyRegistrationResponse({
        response: parsed.data.response as unknown as RegistrationResponseJSON,
        expectedChallenge: chal.challenge,
        expectedOrigin: allowedOriginsForCheck,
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
      if (isMissingSchemaError(err)) throw err;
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
    try {
      const cfg = c.get('runtimeConfig');
      if (cfg.isProduction && !cfg.securitySecretsReady) {
        return c.json(
          { error: 'SECURITY_CONFIGURATION_INCOMPLETE', message: 'Server security secrets are incomplete.' },
          503
        );
      }
      const body = await c.req.json().catch(() => ({}));
      const parsed = z.object({ email: z.string().email().optional().or(z.literal('')) }).safeParse(body);
      if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

      const db = c.env.DB;
      const { rpID, primaryOrigin } = resolveWebAuthnContext(
        c.req.raw.headers,
        c.req.url,
        c.env,
        cfg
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
          transports: safeParseTransports(cr.transports_json),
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
        .bind(challengeId, userId, options.challenge, rpID, primaryOrigin)
        .run();

      return c.json({ challengeId, options });
    } catch (err) {
      if (isMissingSchemaError(err)) throw err;
      return c.json(
        {
          error: 'WEBAUTHN_OPTIONS_ERROR',
          message: err instanceof Error ? err.message : 'Unable to start passkey authentication.',
        },
        400
      );
    }
  });

  app.post('/login/verify', webauthnLimiter, async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        challengeId: z.string().min(6).optional(),
        response: z.record(z.string(), z.unknown()).optional(),
        mfaChallengeToken: z.string().min(16).optional(),
        mfaCode: z.string().trim().optional(),
        recoveryCode: z.string().trim().optional(),
      })
      .safeParse(body);

    if (!parsed.success) {
      return c.json({ error: 'VALIDATION_ERROR', message: 'Invalid passkey sign-in payload.' }, 400);
    }

    const db = c.env.DB;
    const cfg = c.get('runtimeConfig');
    if (cfg.isProduction && !cfg.securitySecretsReady) {
      return c.json(
        { error: 'SECURITY_CONFIGURATION_INCOMPLETE', message: 'Server security secrets are incomplete.' },
        503
      );
    }
    const ip = getClientIp(c.req.raw.headers);

    type CredJoinRow = {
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
      locked_until: string | null;
      email_verified: number;
      mfa_enabled: number;
      mfa_secret: string | null;
      mfa_last_used_step: number | null;
      mfa_recovery_codes_json: string | null;
      pi_uid: string | null;
      pi_username: string | null;
      pi_wallet_address: string | null;
      has_password: number;
      merchant_id: string | null;
    };

    const fetchCredRow = async (
      whereSql: string,
      params: unknown[]
    ): Promise<{ row: CredJoinRow | null; pre0011: boolean }> => {
      try {
        const row = await db
          .prepare(
            `SELECT wc.*, u.email, u.full_name, u.role, u.status, u.locked_until, u.email_verified,
                    u.mfa_enabled, u.mfa_secret, u.mfa_last_used_step, u.mfa_recovery_codes_json,
                    u.pi_uid, u.pi_username, u.pi_wallet_address, (u.password_hash IS NOT NULL AND u.password_hash != '') as has_password,
                    m.id as merchant_id
             FROM webauthn_credentials wc
             JOIN users u ON u.id = wc.user_id
             LEFT JOIN merchants m ON m.user_id = u.id
             WHERE ${whereSql}`
          )
          .bind(...params)
          .first<CredJoinRow>();
        return { row: row ?? null, pre0011: false };
      } catch (err) {
        if (!isMissingSchemaError(err)) throw err;
        logStructured('warn', 'd1_pre_0011_fallback', { route: 'webauthn_login_verify', message: err instanceof Error ? err.message : String(err) });
        const row = await db
          .prepare(
            `SELECT wc.*, u.email, u.full_name, u.role, u.status, u.locked_until, u.email_verified,
                    u.mfa_enabled, u.mfa_secret,
                    u.pi_uid, u.pi_username, u.pi_wallet_address, (u.password_hash IS NOT NULL AND u.password_hash != '') as has_password,
                    m.id as merchant_id
             FROM webauthn_credentials wc
             JOIN users u ON u.id = wc.user_id
             LEFT JOIN merchants m ON m.user_id = u.id
             WHERE ${whereSql}`
          )
          .bind(...params)
          .first<Omit<CredJoinRow, 'mfa_last_used_step' | 'mfa_recovery_codes_json'>>();
        return {
          row: row ? { ...row, mfa_last_used_step: null, mfa_recovery_codes_json: null } : null,
          pre0011: true,
        };
      }
    };

    let credRow: CredJoinRow | null = null;
    let pre0011Schema = false;
    let newCounterToSave: number | null = null;

    if (parsed.data.mfaChallengeToken) {
      const mfaTicket = await verifyPasskeyMfaPendingTokenAsync(parsed.data.mfaChallengeToken, cfg.sessionSecret);
      if (!mfaTicket.valid || !mfaTicket.userId || !mfaTicket.credId) {
        return c.json(
          { error: 'CHALLENGE_EXPIRED_OR_INVALID', message: 'Passkey verification expired. Please tap your passkey again.' },
          401
        );
      }

      const consumeHash = await sha256HexAsync(parsed.data.mfaChallengeToken);
      const consumeRes = await db
        .prepare(
          `INSERT OR IGNORE INTO idempotency_keys (idempotency_key, scope, response_status, response_body_json)
           VALUES (?, 'webauthn_mfa_ticket', 200, '{}')`
        )
        .bind(`wa_mfa:${consumeHash}`)
        .run();

      if ((consumeRes.meta?.changes || 0) === 0) {
        return c.json(
          { error: 'CHALLENGE_EXPIRED_OR_INVALID', message: 'Passkey verification already used. Please tap your passkey again.' },
          401
        );
      }

      const fetched = await fetchCredRow('wc.id = ? AND wc.user_id = ?', [mfaTicket.credId, mfaTicket.userId]);
      credRow = fetched.row;
      pre0011Schema = fetched.pre0011;

      if (!credRow || credRow.status !== 'ACTIVE') {
        return c.json({ error: 'INVALID_WEBAUTHN_CREDENTIAL', message: 'Biometric passkey not recognized.' }, 401);
      }
    } else {
      if (!parsed.data.challengeId || !parsed.data.response) {
        return c.json({ error: 'VALIDATION_ERROR', message: 'Missing passkey challenge or device assertion.' }, 400);
      }

      const incomingCredId = getWebAuthnCredentialId(parsed.data.response);
      if (!incomingCredId) {
        return c.json(
          {
            error: 'INVALID_WEBAUTHN_RESPONSE',
            message: 'Browser returned an incomplete biometric credential response. Please try again.',
          },
          400
        );
      }

      const chal = await db
        .prepare(
          `SELECT * FROM webauthn_challenges
           WHERE id = ? AND flow_type = 'SESSION_AUTH' AND datetime(expires_at) > datetime('now')`
        )
        .bind(parsed.data.challengeId)
        .first<{ id: string; user_id: string | null; challenge: string; rp_id: string; expected_origin: string }>();

      if (!chal) {
        return c.json(
          { error: 'CHALLENGE_EXPIRED_OR_INVALID', message: 'Biometric sign-in challenge expired. Please try again.' },
          400
        );
      }
      await db.prepare('DELETE FROM webauthn_challenges WHERE id = ?').bind(chal.id).run();

      const fetchedByCred = await fetchCredRow('wc.credential_id = ?', [incomingCredId]);
      credRow = fetchedByCred.row;
      pre0011Schema = pre0011Schema || fetchedByCred.pre0011;

      if (!credRow || credRow.status !== 'ACTIVE' || (chal.user_id && chal.user_id !== credRow.user_id)) {
        return c.json({ error: 'INVALID_WEBAUTHN_CREDENTIAL', message: 'No matching active passkey found on this account.' }, 401);
      }

      if (credRow.locked_until && parseSqliteUtcMs(credRow.locked_until) > Date.now()) {
        return c.json(
          {
            error: 'ACCOUNT_TEMPORARILY_LOCKED',
            message: 'Too many failed attempts. Please wait 15 minutes before trying again.',
          },
          429
        );
      }

      try {
        const pubBytes = base64ToUint8Array(credRow.public_key_b64);
        const ctx = resolveWebAuthnContext(c.req.raw.headers, c.req.url, c.env, cfg);
        const expectedOrigins = Array.from(new Set([chal.expected_origin, ...ctx.expectedOrigins]));
        const verification = await verifyAuthenticationResponse({
          response: parsed.data.response as unknown as AuthenticationResponseJSON,
          expectedChallenge: chal.challenge,
          expectedOrigin: expectedOrigins,
          expectedRPID: chal.rp_id,
          requireUserVerification: true,
          credential: {
            id: credRow.credential_id,
            publicKey: new Uint8Array(
              pubBytes.buffer.slice(pubBytes.byteOffset, pubBytes.byteOffset + pubBytes.byteLength)
            ) as Uint8Array<ArrayBuffer>,
            counter: credRow.counter,
            transports: safeParseTransports(credRow.transports_json),
          },
        });

        if (!verification.verified) {
          return c.json({ error: 'WEBAUTHN_AUTH_FAILED', message: 'Biometric passkey verification failed.' }, 401);
        }
        newCounterToSave = verification.authenticationInfo.newCounter;
      } catch (err) {
        return c.json(
          {
            error: 'WEBAUTHN_AUTH_ERROR',
            message: err instanceof Error ? err.message : 'Biometric authentication failed',
          },
          401
        );
      }
    }

    if (credRow.locked_until && parseSqliteUtcMs(credRow.locked_until) > Date.now()) {
      return c.json(
        {
          error: 'ACCOUNT_TEMPORARILY_LOCKED',
          message: 'Too many failed attempts. Please wait 15 minutes before trying again.',
        },
        429
      );
    }

    // Second-factor enforcement when 2FA is enabled: passkey does NOT silently bypass 2FA
    let updatedMfaStep: number | null = null;
    let updatedRecoveryJson: string | null = null;
    let remainingCodes = countRemainingRecoveryCodes(credRow.mfa_recovery_codes_json);

    if (credRow.mfa_enabled && credRow.mfa_secret) {
      const mfaInput = parsed.data.mfaCode?.trim() || '';
      const recInput = parsed.data.recoveryCode?.trim() || '';
      let secondFactorOk = false;

      if (mfaInput) {
        if (/^\d{6}$/.test(mfaInput)) {
          const plainSecret = await decryptMfaSecretAsync(credRow.mfa_secret, c.env);
          if (plainSecret) {
            const check = await verifyTotpCodeWithStepAsync(plainSecret, mfaInput, credRow.mfa_last_used_step);
            if (check.valid && check.matchedStep !== null) {
              secondFactorOk = true;
              updatedMfaStep = check.matchedStep;
            }
          }
        } else {
          const rec = await consumeMfaRecoveryCodeAsync(credRow.mfa_recovery_codes_json, mfaInput);
          if (rec.valid) {
            secondFactorOk = true;
            updatedRecoveryJson = rec.updatedJson;
            remainingCodes = rec.remaining;
          }
        }
      } else if (recInput) {
        const rec = await consumeMfaRecoveryCodeAsync(credRow.mfa_recovery_codes_json, recInput);
        if (rec.valid) {
          secondFactorOk = true;
          updatedRecoveryJson = rec.updatedJson;
          remainingCodes = rec.remaining;
        }
      }

      if (!secondFactorOk) {
        if (newCounterToSave !== null) {
          await db
            .prepare("UPDATE webauthn_credentials SET counter = ?, last_used_at = datetime('now') WHERE id = ?")
            .bind(newCounterToSave, credRow.id)
            .run();
        }
        const mfaChallengeToken = await createPasskeyMfaPendingTokenAsync(credRow.user_id, credRow.id, cfg.sessionSecret);
        return c.json(
          {
            error: 'MFA_REQUIRED',
            message: 'Passkey verified. Enter your 6-digit authenticator code or single-use recovery code to finish signing in.',
            mfaChallengeToken,
          },
          401
        );
      }
    }

    try {
      const sessionToken = generateOpaqueToken(32);
      const sessionId = generateId('ses');
      const csrfToken = await generateSessionCsrfTokenAsync(sessionId, cfg.sessionSecret);
      const tokenHash = await sha256HexAsync(sessionToken);

      const sessionStmt = db
        .prepare(
          `INSERT INTO sessions (id, user_id, token_hash, csrf_token, ip_address, user_agent, webauthn_verified_at, last_activity_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'), datetime('now', '+7 days'))`
        )
        .bind(sessionId, credRow.user_id, tokenHash, csrfToken, ip, c.req.header('user-agent') || null);

      const auditStmt = await buildAuditInsertStatement(db, {
        actorUserId: credRow.user_id,
        actorRole: credRow.role,
        action: 'WEBAUTHN_LOGIN_SUCCEEDED',
        entityType: 'user',
        entityId: credRow.user_id,
        natureOfChange: 'Authenticated user session via WebAuthn biometric hardware passkey',
        metadata: { credentialId: credRow.id, recoveryCodeUsed: updatedRecoveryJson !== null },
        ipAddress: ip,
      });

      const buildBatch = (useLegacySchema: boolean): D1PreparedStatement[] => {
        const stmts: D1PreparedStatement[] = [];
        if (newCounterToSave !== null) {
          stmts.push(
            db
              .prepare("UPDATE webauthn_credentials SET counter = ?, last_used_at = datetime('now') WHERE id = ?")
              .bind(newCounterToSave, credRow!.id)
          );
        }
        if (!useLegacySchema) {
          if (updatedMfaStep !== null) {
            stmts.push(
              db
                .prepare("UPDATE users SET mfa_last_used_step = ?, updated_at = datetime('now') WHERE id = ?")
                .bind(updatedMfaStep, credRow!.user_id)
            );
          }
          if (updatedRecoveryJson !== null) {
            stmts.push(
              db
                .prepare("UPDATE users SET mfa_recovery_codes_json = ?, updated_at = datetime('now') WHERE id = ?")
                .bind(updatedRecoveryJson, credRow!.user_id)
            );
          }
        }
        stmts.push(sessionStmt, auditStmt.statement);
        return stmts;
      };

      try {
        await db.batch(buildBatch(pre0011Schema));
      } catch (batchErr) {
        if (!isMissingSchemaError(batchErr)) throw batchErr;
        await db.batch(buildBatch(true));
      }
      setSessionCookie(c, sessionToken, cfg.isProduction);

      const webviewSessionToken = isEmbeddedWebViewRequest(c.req.raw) ? sessionToken : undefined;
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
          recoveryCodesRemaining: remainingCodes,
          hasPassword: Boolean(credRow.has_password),
          piUid: credRow.pi_uid,
          piUsername: credRow.pi_username,
          piWalletAddress: credRow.pi_wallet_address,
          merchantId: credRow.merchant_id || undefined,
        },
        csrfToken,
        ...(webviewSessionToken ? { webviewSessionToken } : {}),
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
    try {
      const cfg = c.get('runtimeConfig');
      if (cfg.isProduction && !cfg.securitySecretsReady) {
        return c.json(
          { error: 'SECURITY_CONFIGURATION_INCOMPLETE', message: 'Server security secrets are incomplete.' },
          503
        );
      }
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

      const { rpID, primaryOrigin } = resolveWebAuthnContext(
        c.req.raw.headers,
        c.req.url,
        c.env,
        cfg
      );

      const options = await generateAuthenticationOptions({
        rpID,
        allowCredentials: creds.map((cr) => ({
          id: cr.credential_id,
          transports: safeParseTransports(cr.transports_json),
        })),
        userVerification: 'required',
      });

      const challengeId = generateId('wac');
      await db
        .prepare(
          `INSERT INTO webauthn_challenges (id, user_id, challenge, flow_type, rp_id, expected_origin, expires_at)
           VALUES (?, ?, ?, 'STEP_UP', ?, ?, datetime('now', '+5 minutes'))`
        )
        .bind(challengeId, auth.userId, options.challenge, rpID, primaryOrigin)
        .run();

      return c.json({ challengeId, options });
    } catch (err) {
      if (isMissingSchemaError(err)) throw err;
      return c.json(
        {
          error: 'WEBAUTHN_OPTIONS_ERROR',
          message: err instanceof Error ? err.message : 'Unable to start biometric step-up challenge.',
        },
        400
      );
    }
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

    const incomingCredId = getWebAuthnCredentialId(parsed.data.response);
    if (!incomingCredId) {
      return c.json(
        {
          error: 'INVALID_WEBAUTHN_RESPONSE',
          message: 'Biometric response was incomplete. Please try again.',
        },
        400
      );
    }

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
      .bind(incomingCredId, auth.userId)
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
      const ctx = resolveWebAuthnContext(c.req.raw.headers, c.req.url, c.env, c.get('runtimeConfig'));
      const expectedOrigins = Array.from(new Set([chal.expected_origin, ...ctx.expectedOrigins]));
      const verification = await verifyAuthenticationResponse({
        response: authResp,
        expectedChallenge: chal.challenge,
        expectedOrigin: expectedOrigins,
        expectedRPID: chal.rp_id,
        requireUserVerification: true,
        credential: {
          id: credRow.credential_id,
          publicKey: new Uint8Array(
            pubBytes.buffer.slice(pubBytes.byteOffset, pubBytes.byteOffset + pubBytes.byteLength)
          ) as Uint8Array<ArrayBuffer>,
          counter: credRow.counter,
          transports: safeParseTransports(credRow.transports_json),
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
      if (isMissingSchemaError(err)) throw err;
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
