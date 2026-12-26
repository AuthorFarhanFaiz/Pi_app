import type { MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { normalizePublicEmail, UserRole } from '../../../packages/shared/src/types.ts';
import {
  generateId,
  generateOpaqueToken,
  hmacSha256HexAsync,
  redactSecrets,
  sha256HexAsync,
  timingSafeStringEqualAsync,
} from './crypto.ts';
import type { AuthenticatedContext, WorkerEnv, WorkerVariables } from './types.ts';

type AppMiddleware = MiddlewareHandler<{ Bindings: WorkerEnv; Variables: WorkerVariables }>;

export function getClientIp(headers: Headers): string {
  const cfIp = headers.get('cf-connecting-ip')?.trim();
  if (cfIp) return cfIp;
  const xff = headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  return xff || 'unknown';
}

export function isHttpsRequest(req: Request): boolean {
  const proto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
  if (proto) return proto === 'https';
  try {
    return new URL(req.url).protocol === 'https:';
  } catch {
    return false;
  }
}

export function isEmbeddedWebViewRequest(req: Request): boolean {
  const ctx = (req.headers.get('x-client-context') || '').trim().toLowerCase();
  if (ctx === 'pi-webview') return true;
  const dest = (req.headers.get('sec-fetch-dest') || '').trim().toLowerCase();
  if (dest === 'iframe') return true;
  const ua = req.headers.get('user-agent') || '';
  if (/PiBrowser|PiNet/i.test(ua)) return true;
  if (/;\s*wv\)/i.test(ua)) return true;
  if (/iPhone|iPad|iPod/i.test(ua) && /AppleWebKit/i.test(ua) && !/Safari/i.test(ua)) return true;
  return false;
}

export function setSessionCookie(
  c: Parameters<AppMiddleware>[0],
  sessionToken: string,
  _isProduction: boolean
) {
  const isHttps = isHttpsRequest(c.req.raw);
  setCookie(c, 'ptc_session', sessionToken, {
    httpOnly: true,
    sameSite: isHttps ? 'None' : 'Lax',
    secure: isHttps,
    ...(isHttps ? { partitioned: true } : {}),
    path: '/',
    maxAge: 7 * 24 * 60 * 60,
  });
}

export function clearSessionCookie(c: Parameters<AppMiddleware>[0]) {
  const isHttps = isHttpsRequest(c.req.raw);
  deleteCookie(c, 'ptc_session', {
    path: '/',
    secure: isHttps,
    sameSite: isHttps ? 'None' : 'Lax',
    ...(isHttps ? { partitioned: true } : {}),
  });
}

export function logStructured(level: 'info' | 'warn' | 'error', event: string, data: Record<string, unknown> = {}): void {
  const entry = {
    ts: new Date().toISOString(),
    level,
    event,
    ...redactSecrets(data),
  };
  if (level === 'error') {
    console.error(JSON.stringify(entry));
  } else {
    console.log(JSON.stringify(entry));
  }
}

export const requestIdMiddleware: AppMiddleware = async (c, next) => {
  const incoming = c.req.header('x-request-id')?.trim() || '';
  const safeId = /^[a-zA-Z0-9_-]{8,64}$/.test(incoming) ? incoming : `req_${generateOpaqueToken(10)}`;
  c.set('requestId', safeId);
  await next();
  c.res.headers.set('X-Request-Id', safeId);
};

export const apiNoStoreMiddleware: AppMiddleware = async (_c, next) => {
  await next();
};

export function applyNoStoreHeaders(headers: Headers) {
  headers.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  headers.set('Pragma', 'no-cache');
  headers.set('Expires', '0');
}

export function createRateLimiter(options: { windowMs: number; maxRequests: number; keyPrefix: string }): AppMiddleware {
  const localHits = new Map<string, { count: number; resetAt: number }>();

  return async (c, next) => {
    const ip = getClientIp(c.req.raw.headers);
    const windowSec = Math.max(1, Math.floor(options.windowMs / 1000));
    const bucket = Math.floor(Date.now() / options.windowMs);
    const resetAtSec = (bucket + 1) * windowSec;
    const kvKey = `rl:${options.keyPrefix}:${ip}:${bucket}`;

    let count = 1;
    if (c.env.KV_STORE) {
      try {
        const existing = await c.env.KV_STORE.get(kvKey);
        count = existing ? Number(existing) + 1 : 1;
        await c.env.KV_STORE.put(kvKey, String(count), { expirationTtl: Math.max(60, windowSec * 2) });
      } catch {
        // Fallback to in-isolate limiter if KV transient error occurs
        count = 1;
      }
    } else {
      const now = Date.now();
      if (localHits.size > 5000) {
        for (const [k, v] of localHits.entries()) {
          if (v.resetAt <= now) localHits.delete(k);
        }
      }
      const key = `${options.keyPrefix}:${ip}`;
      const rec = localHits.get(key);
      if (!rec || rec.resetAt <= now) {
        localHits.set(key, { count: 1, resetAt: now + options.windowMs });
        count = 1;
      } else {
        rec.count += 1;
        count = rec.count;
      }
    }

    if (count > options.maxRequests) {
      const retryAfter = Math.max(1, resetAtSec - Math.floor(Date.now() / 1000));
      c.res = c.json(
        {
          error: 'RATE_LIMIT_EXCEEDED',
          message: 'Too many requests. Please try again later.',
        },
        429,
        {
          'Retry-After': String(retryAfter),
          'X-RateLimit-Limit': String(options.maxRequests),
          'X-RateLimit-Remaining': '0',
          'X-RateLimit-Reset': String(resetAtSec),
        }
      );
      return;
    }

    await next();
    c.res.headers.set('X-RateLimit-Limit', String(options.maxRequests));
    c.res.headers.set('X-RateLimit-Remaining', String(Math.max(0, options.maxRequests - count)));
    c.res.headers.set('X-RateLimit-Reset', String(resetAtSec));
  };
}

export async function getIdleSessionPolicy(db: D1Database): Promise<{
  timeoutSeconds: number;
  warningSeconds: number;
}> {
  let timeoutSeconds = 900;
  let warningSeconds = 60;
  try {
    const res = await db
      .prepare("SELECT key, value FROM system_settings WHERE key IN ('idle_session_timeout_seconds', 'idle_warning_seconds')")
      .all<{ key: string; value: string }>();
    for (const r of res.results || []) {
      if (r.key === 'idle_session_timeout_seconds') {
        const parsed = Number(r.value);
        if (Number.isFinite(parsed) && parsed >= 10 && parsed <= 86400) {
          timeoutSeconds = Math.floor(parsed);
        }
      } else if (r.key === 'idle_warning_seconds') {
        const parsed = Number(r.value);
        if (Number.isFinite(parsed) && parsed >= 5 && parsed <= 600) {
          warningSeconds = Math.floor(parsed);
        }
      }
    }
  } catch {
    // fallback to defaults
  }
  if (warningSeconds >= timeoutSeconds) {
    warningSeconds = Math.max(5, Math.floor(timeoutSeconds / 3));
  }
  return { timeoutSeconds, warningSeconds };
}

function parseSqliteUtcTimestampMs(ts: string | null | undefined): number {
  if (!ts) return NaN;
  if (ts.includes('T')) return new Date(ts).getTime();
  return new Date(`${ts.replace(' ', 'T')}Z`).getTime();
}

export async function generateSessionCsrfTokenAsync(sessionId: string, sessionSecret: string): Promise<string> {
  const nonce = generateOpaqueToken(20);
  const sig = (await hmacSha256HexAsync(sessionSecret, `${sessionId}.${nonce}`)).slice(0, 32);
  return `${nonce}.${sig}`;
}

export async function computeAuditEntryHashAsync(params: {
  prevHash: string;
  id: string;
  actorUserId: string | null;
  actorRole: string | null;
  action: string;
  entityType: string;
  entityId: string;
  metadataJson: string;
  natureOfChange: string;
  ipAddress: string | null;
  createdAt: string;
}): Promise<string> {
  const payload = [
    params.prevHash,
    params.id,
    params.actorUserId ?? '',
    params.actorRole ?? '',
    params.action,
    params.entityType,
    params.entityId,
    params.metadataJson,
    params.natureOfChange,
    params.ipAddress ?? '',
    params.createdAt,
  ].join('|');
  return sha256HexAsync(payload);
}

export async function buildAuditInsertStatement(
  db: D1Database,
  params: {
    actorUserId?: string;
    actorRole?: string;
    action: string;
    entityType: string;
    entityId: string;
    natureOfChange?: string;
    metadata?: Record<string, unknown>;
    ipAddress?: string;
  },
  overridePrevHash?: string,
  whereCondition?: { clause: string; bindings: unknown[] }
): Promise<{ id: string; entryHash: string; statement: D1PreparedStatement }> {
  const id = generateId('aud');
  const createdAt = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const metadataJson = JSON.stringify(redactSecrets(params.metadata ?? {}));
  const natureOfChange =
    params.natureOfChange || `${params.action} on ${params.entityType} (${params.entityId})`;

  let prevHash: string = overridePrevHash || '';
  if (!prevHash) {
    const lastRow = await db
      .prepare('SELECT entry_hash FROM audit_logs ORDER BY rowid DESC LIMIT 1')
      .first<{ entry_hash?: string }>();
    prevHash = lastRow?.entry_hash && lastRow.entry_hash.length > 0 ? lastRow.entry_hash : 'GENESIS_0000000000000000';
  }

  const entryHash = await computeAuditEntryHashAsync({
    prevHash,
    id,
    actorUserId: params.actorUserId ?? null,
    actorRole: params.actorRole ?? null,
    action: params.action,
    entityType: params.entityType,
    entityId: params.entityId,
    metadataJson,
    natureOfChange,
    ipAddress: params.ipAddress ?? null,
    createdAt,
  });

  const baseBindings = [
    id,
    params.actorUserId ?? null,
    params.actorRole ?? null,
    params.action,
    params.entityType,
    params.entityId,
    metadataJson,
    natureOfChange,
    prevHash,
    entryHash,
    params.ipAddress ?? null,
    createdAt,
  ];

  const statement = whereCondition
    ? db
        .prepare(
          `INSERT INTO audit_logs
             (id, actor_user_id, actor_role, action, entity_type, entity_id, metadata_json, nature_of_change, prev_hash, entry_hash, ip_address, created_at)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
           WHERE ${whereCondition.clause}`
        )
        .bind(...baseBindings, ...whereCondition.bindings)
    : db
        .prepare(
          `INSERT INTO audit_logs
             (id, actor_user_id, actor_role, action, entity_type, entity_id, metadata_json, nature_of_change, prev_hash, entry_hash, ip_address, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(...baseBindings);

  return { id, entryHash, statement };
}

export async function writeAuditLog(
  db: D1Database,
  params: {
    actorUserId?: string;
    actorRole?: string;
    action: string;
    entityType: string;
    entityId: string;
    natureOfChange?: string;
    metadata?: Record<string, unknown>;
    ipAddress?: string;
  }
): Promise<{ id: string; entryHash: string }> {
  // D1 requests can execute concurrently. A read-then-insert without a
  // compare-and-swap condition lets two writers extend the same previous hash,
  // creating a fork in the immutable audit chain. Guard each INSERT with the
  // current head hash and retry when another writer wins the race.
  const maxAttempts = 12;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const lastRow = await db
      .prepare('SELECT entry_hash FROM audit_logs ORDER BY rowid DESC LIMIT 1')
      .first<{ entry_hash?: string }>();
    const prevHash =
      lastRow?.entry_hash && lastRow.entry_hash.length > 0
        ? lastRow.entry_hash
        : 'GENESIS_0000000000000000';

    const { id, entryHash, statement } = await buildAuditInsertStatement(
      db,
      params,
      prevHash,
      {
        clause:
          "COALESCE(NULLIF((SELECT entry_hash FROM audit_logs ORDER BY rowid DESC LIMIT 1), ''), 'GENESIS_0000000000000000') = ?",
        bindings: [prevHash],
      }
    );
    const result = await statement.run();
    if ((result.meta?.changes ?? 0) === 1) {
      return { id, entryHash };
    }
  }

  throw new Error('AUDIT_CHAIN_CONCURRENCY_RETRY_EXHAUSTED');
}

export async function verifyAuditLogChain(db: D1Database): Promise<{
  valid: boolean;
  totalEntries: number;
  verifiedEntries: number;
  brokenEntryId: string | null;
  brokenReason: 'MISSING_ENTRY_HASH' | 'INVALID_ENTRY_HASH_FORMAT' | 'PREV_HASH_MISMATCH' | 'ENTRY_HASH_MISMATCH' | null;
  expectedPrevHash: string | null;
  actualPrevHash: string | null;
}> {
  const res = await db
    .prepare(
      `SELECT id, actor_user_id, actor_role, action, entity_type, entity_id,
              metadata_json, nature_of_change, prev_hash, entry_hash, ip_address, created_at
       FROM audit_logs
       ORDER BY rowid ASC`
    )
    .all<{
      id: string;
      actor_user_id: string | null;
      actor_role: string | null;
      action: string;
      entity_type: string;
      entity_id: string;
      metadata_json: string;
      nature_of_change: string;
      prev_hash: string;
      entry_hash: string | null;
      ip_address: string | null;
      created_at: string;
    }>();

  const rows = res.results || [];
  let expectedPrevHash = 'GENESIS_0000000000000000';
  let verifiedEntries = 0;

  for (const row of rows) {
    if (!row.entry_hash) {
      return {
        valid: false,
        totalEntries: rows.length,
        verifiedEntries,
        brokenEntryId: row.id,
        brokenReason: 'MISSING_ENTRY_HASH',
        expectedPrevHash,
        actualPrevHash: row.prev_hash || null,
      };
    }
    if (!/^[a-f0-9]{64}$/i.test(row.entry_hash)) {
      return {
        valid: false,
        totalEntries: rows.length,
        verifiedEntries,
        brokenEntryId: row.id,
        brokenReason: 'INVALID_ENTRY_HASH_FORMAT',
        expectedPrevHash,
        actualPrevHash: row.prev_hash || null,
      };
    }
    if (row.prev_hash !== expectedPrevHash) {
      return {
        valid: false,
        totalEntries: rows.length,
        verifiedEntries,
        brokenEntryId: row.id,
        brokenReason: 'PREV_HASH_MISMATCH',
        expectedPrevHash,
        actualPrevHash: row.prev_hash || null,
      };
    }
    const recomputed = await computeAuditEntryHashAsync({
      prevHash: row.prev_hash,
      id: row.id,
      actorUserId: row.actor_user_id,
      actorRole: row.actor_role,
      action: row.action,
      entityType: row.entity_type,
      entityId: row.entity_id,
      metadataJson: row.metadata_json,
      natureOfChange: row.nature_of_change || '',
      ipAddress: row.ip_address,
      createdAt: row.created_at,
    });
    if (recomputed !== row.entry_hash) {
      return {
        valid: false,
        totalEntries: rows.length,
        verifiedEntries,
        brokenEntryId: row.id,
        brokenReason: 'ENTRY_HASH_MISMATCH',
        expectedPrevHash,
        actualPrevHash: row.prev_hash || null,
      };
    }
    expectedPrevHash = row.entry_hash;
    verifiedEntries += 1;
  }

  return {
    valid: true,
    totalEntries: rows.length,
    verifiedEntries,
    brokenEntryId: null,
    brokenReason: null,
    expectedPrevHash: null,
    actualPrevHash: null,
  };
}

export const attachAuthMiddleware: AppMiddleware = async (c, next) => {
  try {
    const db = c.env.DB;
    if (!db) {
      await next();
      return;
    }

    const authHeader = c.req.header('authorization');
    if (authHeader && authHeader.startsWith('Bearer ptc_')) {
      const rawKey = authHeader.slice('Bearer '.length).trim();
      const keyHash = await sha256HexAsync(rawKey);
      const row = await db
        .prepare(
          `SELECT ac.id as cred_id, ac.merchant_id, m.user_id, u.email, u.pi_username, u.full_name, u.role, u.status,
                  u.email_verified, (u.password_hash IS NOT NULL AND u.password_hash != '') as has_password
           FROM api_credentials ac
           JOIN merchants m ON m.id = ac.merchant_id
           JOIN users u ON u.id = m.user_id
           WHERE ac.key_hash = ? AND ac.is_active = 1`
        )
        .bind(keyHash)
        .first<{
          cred_id: string;
          merchant_id: string;
          user_id: string;
          email: string | null;
          pi_username: string | null;
          full_name: string;
          role: UserRole;
          status: string;
          email_verified: number;
          has_password: number;
        }>();

      if (row && row.status === 'ACTIVE' && (!c.get('runtimeConfig').isProduction || !row.has_password || row.email_verified)) {
        await db
          .prepare("UPDATE api_credentials SET last_used_at = datetime('now') WHERE id = ?")
          .bind(row.cred_id)
          .run();
        c.set('auth', {
          userId: row.user_id,
          role: row.role,
          email: normalizePublicEmail(row.email),
          piUsername: row.pi_username ?? null,
          fullName: row.full_name,
          merchantId: row.merchant_id,
          authType: 'API_KEY',
        });
      }
      await next();
      return;
    }

    const headerSessionToken = c.req.header('x-session-token')?.trim() || '';
    const cookieSessionToken = getCookie(c, 'ptc_session');
    const sessionToken = headerSessionToken || cookieSessionToken;
    if (sessionToken) {
      const tokenHash = await sha256HexAsync(sessionToken);
      const sessionRow = await db
        .prepare(
          `SELECT s.id as session_id, s.csrf_token, s.expires_at,
                  COALESCE(s.last_activity_at, s.created_at) as last_activity_at,
                  u.id as user_id, u.email, u.pi_username, u.full_name, u.role, u.status,
                  u.email_verified, (u.password_hash IS NOT NULL AND u.password_hash != '') as has_password,
                  m.id as merchant_id
           FROM sessions s
           JOIN users u ON u.id = s.user_id
           LEFT JOIN merchants m ON m.user_id = u.id
           WHERE s.token_hash = ?`
        )
        .bind(tokenHash)
        .first<{
          session_id: string;
          csrf_token: string;
          expires_at: string;
          last_activity_at: string;
          user_id: string;
          email: string | null;
          pi_username: string | null;
          full_name: string;
          role: UserRole;
          status: string;
          email_verified: number;
          has_password: number;
          merchant_id: string | null;
        }>();

      if (
        sessionRow &&
        sessionRow.status === 'ACTIVE' &&
        c.get('runtimeConfig').isProduction &&
        sessionRow.has_password &&
        !sessionRow.email_verified
      ) {
        await db.prepare('DELETE FROM sessions WHERE id = ?').bind(sessionRow.session_id).run();
        clearSessionCookie(c);
        await next();
        return;
      }

      if (
        sessionRow &&
        sessionRow.status === 'ACTIVE' &&
        parseSqliteUtcTimestampMs(sessionRow.expires_at) > Date.now()
      ) {
        const { timeoutSeconds } = await getIdleSessionPolicy(db);
        const lastActivityMs = parseSqliteUtcTimestampMs(sessionRow.last_activity_at);
        const isIdleExpired =
          Number.isFinite(lastActivityMs) && Date.now() - lastActivityMs > timeoutSeconds * 1000;

        if (isIdleExpired) {
          c.set('sessionAuthError', 'SESSION_IDLE_EXPIRED');
          try {
            const deletion = await db
              .prepare('DELETE FROM sessions WHERE id = ? AND status = ?')
              .bind(sessionRow.session_id, 'ACTIVE')
              .run();
            // Multiple requests can observe the same expired session concurrently.
            // Only the request that actually deletes the active row may emit the audit event.
            if ((deletion.meta?.changes ?? 0) === 1) {
              await writeAuditLog(db, {
                actorUserId: sessionRow.user_id,
                actorRole: sessionRow.role,
                action: 'SESSION_IDLE_EXPIRED',
                entityType: 'session',
                entityId: sessionRow.session_id,
                natureOfChange: `Session automatically revoked after ${timeoutSeconds}s of inactivity`,
                ipAddress: getClientIp(c.req.raw.headers),
              });
            }
          } catch (cleanupErr) {
            logStructured('warn', 'session_idle_cleanup_failed', {
              requestId: c.get('requestId'),
              sessionId: sessionRow.session_id,
              message: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
            });
          }
          clearSessionCookie(c);
          await next();
          return;
        }

        if (
          c.req.header('x-session-passive') !== '1' &&
          c.req.path !== '/api/v1/auth/logout' &&
          (!Number.isFinite(lastActivityMs) || Date.now() - lastActivityMs >= 60_000)
        ) {
          try {
            await db
              .prepare("UPDATE sessions SET last_activity_at = datetime('now') WHERE id = ?")
              .bind(sessionRow.session_id)
              .run();
          } catch (hbErr) {
            logStructured('warn', 'session_heartbeat_update_failed', {
              requestId: c.get('requestId'),
              sessionId: sessionRow.session_id,
              message: hbErr instanceof Error ? hbErr.message : String(hbErr),
            });
          }
        }

        c.set('auth', {
          userId: sessionRow.user_id,
          role: sessionRow.role,
          email: normalizePublicEmail(sessionRow.email),
          piUsername: sessionRow.pi_username ?? null,
          fullName: sessionRow.full_name,
          merchantId: sessionRow.merchant_id || undefined,
          sessionId: sessionRow.session_id,
          csrfToken: sessionRow.csrf_token,
          authType: 'SESSION',
        });
      }
    }
  } catch (err) {
    logStructured('error', 'session_lookup_failed', {
      requestId: c.get('requestId'),
      path: c.req.path,
      message: err instanceof Error ? err.message : String(err),
    });
    c.set('sessionAuthError', 'AUTH_SERVICE_UNAVAILABLE');
  }
  await next();
};

export const requireAuth: AppMiddleware = async (c, next) => {
  const auth = c.get('auth');
  if (!auth) {
    const authErr = c.get('sessionAuthError');
    if (authErr === 'AUTH_SERVICE_UNAVAILABLE') {
      return c.json(
        {
          error: 'AUTH_SERVICE_UNAVAILABLE',
          message: 'Unable to verify your active session due to a temporary database error. Please retry shortly.',
        },
        503
      );
    }
    if (authErr === 'SESSION_IDLE_EXPIRED') {
      return c.json(
        {
          error: 'SESSION_IDLE_EXPIRED',
          message: 'You were signed out automatically due to inactivity. Please sign in again.',
        },
        401
      );
    }
    return c.json({ error: 'UNAUTHORIZED', message: 'Authentication required' }, 401);
  }
  if (auth.authType === 'SESSION' && !['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
    const csrfHeader = c.req.header('x-csrf-token') || '';
    if (!csrfHeader || !auth.csrfToken || !(await timingSafeStringEqualAsync(csrfHeader, auth.csrfToken))) {
      return c.json(
        { error: 'CSRF_VALIDATION_FAILED', message: 'Invalid or missing X-CSRF-Token header' },
        403
      );
    }
    if (auth.sessionId && csrfHeader.includes('.')) {
      const [nonce, sig] = csrfHeader.split('.');
      const sessionSecret = c.get('runtimeConfig').sessionSecret;
      const expectedSig = (await hmacSha256HexAsync(sessionSecret, `${auth.sessionId}.${nonce}`)).slice(0, 32);
      if (!sig || !(await timingSafeStringEqualAsync(sig, expectedSig))) {
        return c.json(
          { error: 'CSRF_VALIDATION_FAILED', message: 'Session CSRF signature verification failed' },
          403
        );
      }
    }
  }
  await next();
};

export function requireRole(...roles: UserRole[]): AppMiddleware {
  return async (c, next) => {
    const auth = c.get('auth');
    if (!auth) {
      const authErr = c.get('sessionAuthError');
      if (authErr === 'AUTH_SERVICE_UNAVAILABLE') {
        return c.json(
          {
            error: 'AUTH_SERVICE_UNAVAILABLE',
            message: 'Unable to verify your active session due to a temporary database error. Please retry shortly.',
          },
          503
        );
      }
      if (authErr === 'SESSION_IDLE_EXPIRED') {
        return c.json(
          {
            error: 'SESSION_IDLE_EXPIRED',
            message: 'You were signed out automatically due to inactivity. Please sign in again.',
          },
          401
        );
      }
      return c.json({ error: 'UNAUTHORIZED', message: 'Authentication required' }, 401);
    }
    if (!roles.includes(auth.role)) {
      return c.json({ error: 'FORBIDDEN', message: 'Insufficient permissions for this operation' }, 403);
    }
    await next();
  };
}

export async function checkHighValueWebAuthnRequirement(
  db: D1Database,
  auth: AuthenticatedContext | undefined,
  amountStroops: number,
  thresholdStroops = 1_000_000_000
): Promise<{ required: boolean; satisfied: boolean }> {
  if (!auth?.sessionId || amountStroops < thresholdStroops) {
    return { required: false, satisfied: true };
  }

  const credCountRow = await db
    .prepare('SELECT COUNT(*) as cnt FROM webauthn_credentials WHERE user_id = ?')
    .bind(auth.userId)
    .first<{ cnt: number }>();

  if (!credCountRow || credCountRow.cnt === 0) {
    return { required: false, satisfied: true };
  }

  const sessionRow = await db
    .prepare('SELECT webauthn_verified_at FROM sessions WHERE id = ?')
    .bind(auth.sessionId)
    .first<{ webauthn_verified_at: string | null }>();

  if (!sessionRow?.webauthn_verified_at) {
    return { required: true, satisfied: false };
  }

  const verifiedMs = parseSqliteUtcTimestampMs(sessionRow.webauthn_verified_at);
  const withinWindow = Number.isFinite(verifiedMs) && Date.now() - verifiedMs <= 15 * 60 * 1000;
  return { required: true, satisfied: withinWindow };
}
