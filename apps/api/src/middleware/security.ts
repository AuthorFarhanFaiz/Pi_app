import type { Request, Response, NextFunction } from 'express';
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { generateOpaqueToken, hmacSha256Hex, sha256Hex, redactSecrets, timingSafeStringEqual } from '../../../../packages/security/src/crypto.ts';
import { getSessionSecret } from '../config/env.ts';
import { normalizePublicEmail, UserRole } from '../../../../packages/shared/src/types.ts';

export interface AuthenticatedContext {
  userId: string;
  role: UserRole;
  email: string | null;
  piUsername?: string | null;
  fullName: string;
  merchantId?: string;
  sessionId?: string;
  csrfToken?: string;
  authType: 'SESSION' | 'API_KEY';
}

declare global {
  namespace Express {
    interface Request {
      auth?: AuthenticatedContext;
      sessionAuthError?: 'SESSION_IDLE_EXPIRED' | 'AUTH_SERVICE_UNAVAILABLE';
      requestId?: string;
    }
  }
}

export function isExpressHttpsRequest(req: Request): boolean {
  const proto =
    typeof req.headers['x-forwarded-proto'] === 'string'
      ? req.headers['x-forwarded-proto'].split(',')[0].trim()
      : '';
  if (proto) return proto === 'https';
  return Boolean(req.secure);
}

export function isExpressEmbeddedWebViewRequest(req: Request): boolean {
  const ctx = typeof req.headers['x-client-context'] === 'string' ? req.headers['x-client-context'].trim().toLowerCase() : '';
  if (ctx === 'pi-webview') return true;
  const dest = typeof req.headers['sec-fetch-dest'] === 'string' ? req.headers['sec-fetch-dest'].trim().toLowerCase() : '';
  if (dest === 'iframe') return true;
  const ua = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : '';
  if (/PiBrowser|PiNet/i.test(ua)) return true;
  if (/;\s*wv\)/i.test(ua)) return true;
  if (/iPhone|iPad|iPod/i.test(ua) && /AppleWebKit/i.test(ua) && !/Safari/i.test(ua)) return true;
  return false;
}

export function setExpressSessionCookie(req: Request, res: Response, sessionToken: string) {
  const isHttps = isExpressHttpsRequest(req);
  res.cookie('ptc_session', sessionToken, {
    httpOnly: true,
    sameSite: isHttps ? 'none' : 'lax',
    secure: isHttps,
    ...(isHttps ? { partitioned: true } : {}),
    path: '/',
    maxAge: 7 * 24 * 60 * 60 * 1000,
  });
}

export function clearExpressSessionCookie(req: Request, res: Response) {
  const isHttps = isExpressHttpsRequest(req);
  res.clearCookie('ptc_session', {
    path: '/',
    secure: isHttps,
    sameSite: isHttps ? 'none' : 'lax',
    ...(isHttps ? { partitioned: true } : {}),
  });
}

export function requestIdMiddleware(req: Request, res: Response, next: NextFunction) {
  const incoming = typeof req.headers['x-request-id'] === 'string' ? req.headers['x-request-id'].trim() : '';
  const safeId = /^[a-zA-Z0-9_-]{8,64}$/.test(incoming)
    ? incoming
    : `req_${crypto.randomBytes(10).toString('hex')}`;
  req.requestId = safeId;
  res.setHeader('X-Request-Id', safeId);
  return next();
}

export function apiNoStoreMiddleware(_req: Request, res: Response, next: NextFunction) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  return next();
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

export function createRateLimiter(options: { windowMs: number; maxRequests: number; keyPrefix: string }) {
  const hits = new Map<string, { count: number; resetAt: number }>();

  return (req: Request, res: Response, next: NextFunction) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const key = `${options.keyPrefix}:${ip}`;
    const now = Date.now();

    if (hits.size > 5000) {
      for (const [k, v] of hits.entries()) {
        if (v.resetAt <= now) hits.delete(k);
      }
    }

    const record = hits.get(key);

    if (!record || record.resetAt <= now) {
      const resetAt = now + options.windowMs;
      hits.set(key, { count: 1, resetAt });
      res.setHeader('X-RateLimit-Limit', String(options.maxRequests));
      res.setHeader('X-RateLimit-Remaining', String(Math.max(0, options.maxRequests - 1)));
      res.setHeader('X-RateLimit-Reset', String(Math.ceil(resetAt / 1000)));
      return next();
    }

    if (record.count >= options.maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((record.resetAt - now) / 1000));
      res.setHeader('Retry-After', retryAfterSec);
      res.setHeader('X-RateLimit-Limit', String(options.maxRequests));
      res.setHeader('X-RateLimit-Remaining', '0');
      res.setHeader('X-RateLimit-Reset', String(Math.ceil(record.resetAt / 1000)));
      return res.status(429).json({
        error: 'RATE_LIMIT_EXCEEDED',
        message: 'Too many requests. Please try again later.',
      });
    }

    record.count += 1;
    res.setHeader('X-RateLimit-Limit', String(options.maxRequests));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, options.maxRequests - record.count)));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(record.resetAt / 1000)));
    return next();
  };
}

export function getIdleSessionPolicy(db: Database.Database): {
  timeoutSeconds: number;
  warningSeconds: number;
} {
  let timeoutSeconds = 900;
  let warningSeconds = 60;
  try {
    const rows = db
      .prepare("SELECT key, value FROM system_settings WHERE key IN ('idle_session_timeout_seconds', 'idle_warning_seconds')")
      .all() as Array<{ key: string; value: string }>;
    for (const r of rows) {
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
  if (ts.includes('T')) {
    return new Date(ts).getTime();
  }
  return new Date(`${ts.replace(' ', 'T')}Z`).getTime();
}

export function attachAuthMiddleware(db: Database.Database) {
  return (req: Request, res: Response, next: NextFunction) => {
    try {
      // 1. Check Bearer API key (for WooCommerce plugin & external merchant SDKs)
      const authHeader = req.headers.authorization;
      if (authHeader && authHeader.startsWith('Bearer ptc_')) {
        const rawKey = authHeader.slice('Bearer '.length).trim();
        const keyHash = sha256Hex(rawKey);
        const row = db
          .prepare(
            `SELECT ac.id as cred_id, ac.merchant_id, m.user_id, u.email, u.pi_username, u.full_name, u.role, u.status
             FROM api_credentials ac
             JOIN merchants m ON m.id = ac.merchant_id
             JOIN users u ON u.id = m.user_id
             WHERE ac.key_hash = ? AND ac.is_active = 1`
          )
          .get(keyHash) as
          | {
              cred_id: string;
              merchant_id: string;
              user_id: string;
              email: string | null;
              pi_username: string | null;
              full_name: string;
              role: UserRole;
              status: string;
            }
          | undefined;

        if (row && row.status === 'ACTIVE') {
          db.prepare("UPDATE api_credentials SET last_used_at = datetime('now') WHERE id = ?").run(row.cred_id);
          req.auth = {
            userId: row.user_id,
            role: row.role,
            email: normalizePublicEmail(row.email),
            piUsername: row.pi_username ?? null,
            fullName: row.full_name,
            merchantId: row.merchant_id,
            authType: 'API_KEY',
          };
        }
        return next();
      }

      // 2. Check WebView X-Session-Token fallback or HttpOnly session cookie
      const headerSessionToken =
        typeof req.headers['x-session-token'] === 'string' ? req.headers['x-session-token'].trim() : '';
      const cookieSessionToken = req.cookies?.ptc_session as string | undefined;
      const sessionToken = headerSessionToken || cookieSessionToken;
      if (sessionToken) {
        const tokenHash = sha256Hex(sessionToken);
        const sessionRow = db
          .prepare(
            `SELECT s.id as session_id, s.csrf_token, s.expires_at, s.status,
                    COALESCE(s.last_activity_at, s.created_at) as last_activity_at,
                    u.id as user_id, u.email, u.pi_username, u.full_name, u.role, u.status,
                    m.id as merchant_id
             FROM sessions s
             JOIN users u ON u.id = s.user_id
             LEFT JOIN merchants m ON m.user_id = u.id
             WHERE s.token_hash = ?`
          )
          .get(tokenHash) as
          | {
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
              merchant_id: string | null;
            }
          | undefined;

        if (
          sessionRow &&
          sessionRow.status === 'ACTIVE' &&
          parseSqliteUtcTimestampMs(sessionRow.expires_at) > Date.now()
        ) {
          const { timeoutSeconds } = getIdleSessionPolicy(db);
          const lastActivityMs = parseSqliteUtcTimestampMs(sessionRow.last_activity_at);
          const isIdleExpired =
            Number.isFinite(lastActivityMs) && Date.now() - lastActivityMs > timeoutSeconds * 1000;

          if (isIdleExpired) {
            req.sessionAuthError = 'SESSION_IDLE_EXPIRED';
            try {
              const deletion = db
                .prepare('DELETE FROM sessions WHERE id = ? AND status = ?')
                .run(sessionRow.session_id, 'ACTIVE');
              // Concurrent requests may all observe the expired session before cleanup.
              // Only the request that actually revokes the active row may emit its audit event.
              if (deletion.changes === 1) {
                writeAuditLog(db, {
                  actorUserId: sessionRow.user_id,
                  actorRole: sessionRow.role,
                  action: 'SESSION_IDLE_EXPIRED',
                  entityType: 'session',
                  entityId: sessionRow.session_id,
                  natureOfChange: `Session automatically revoked after ${timeoutSeconds}s of inactivity`,
                  ipAddress: req.ip,
                });
              }
            } catch (cleanupErr) {
              logStructured('warn', 'session_idle_cleanup_failed', {
                requestId: req.requestId,
                sessionId: sessionRow.session_id,
                message: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
              });
            }
            clearExpressSessionCookie(req, res);
            return next();
          }

          if (
            req.headers['x-session-passive'] !== '1' &&
            req.path !== '/api/v1/auth/logout' &&
            (!Number.isFinite(lastActivityMs) || Date.now() - lastActivityMs >= 60_000)
          ) {
            try {
              db.prepare("UPDATE sessions SET last_activity_at = datetime('now') WHERE id = ?").run(
                sessionRow.session_id
              );
            } catch (hbErr) {
              logStructured('warn', 'session_heartbeat_update_failed', {
                requestId: req.requestId,
                sessionId: sessionRow.session_id,
                message: hbErr instanceof Error ? hbErr.message : String(hbErr),
              });
            }
          }

          req.auth = {
            userId: sessionRow.user_id,
            role: sessionRow.role,
            email: normalizePublicEmail(sessionRow.email),
            piUsername: sessionRow.pi_username ?? null,
            fullName: sessionRow.full_name,
            merchantId: sessionRow.merchant_id || undefined,
            sessionId: sessionRow.session_id,
            csrfToken: sessionRow.csrf_token,
            authType: 'SESSION',
          };
        }
      }
      return next();
    } catch (err) {
      logStructured('error', 'session_lookup_failed', {
        requestId: req.requestId,
        path: req.path,
        message: err instanceof Error ? err.message : String(err),
      });
      req.sessionAuthError = 'AUTH_SERVICE_UNAVAILABLE';
      return next();
    }
  };
}

export function generateSessionCsrfToken(sessionId: string): string {
  const nonce = generateOpaqueToken(20);
  const sig = hmacSha256Hex(getSessionSecret(), `${sessionId}.${nonce}`).slice(0, 32);
  return `${nonce}.${sig}`;
}

export function requireAuth(req: Request, res: Response, next: NextFunction) {
  if (!req.auth) {
    if (req.sessionAuthError === 'AUTH_SERVICE_UNAVAILABLE') {
      return res.status(503).json({
        error: 'AUTH_SERVICE_UNAVAILABLE',
        message: 'Unable to verify your active session due to a temporary database error. Please retry shortly.',
      });
    }
    if (req.sessionAuthError === 'SESSION_IDLE_EXPIRED') {
      return res.status(401).json({
        error: 'SESSION_IDLE_EXPIRED',
        message: 'You were signed out automatically due to inactivity. Please sign in again.',
      });
    }
    return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Authentication required' });
  }
  // Enforce constant-time CSRF token validation for cookie-authenticated state-changing requests
  if (
    req.auth.authType === 'SESSION' &&
    !['GET', 'HEAD', 'OPTIONS'].includes(req.method)
  ) {
    const csrfHeader = typeof req.headers['x-csrf-token'] === 'string' ? req.headers['x-csrf-token'] : '';
    if (!csrfHeader || !req.auth.csrfToken || !timingSafeStringEqual(csrfHeader, req.auth.csrfToken)) {
      return res.status(403).json({
        error: 'CSRF_VALIDATION_FAILED',
        message: 'Invalid or missing X-CSRF-Token header',
      });
    }
    if (req.auth.sessionId && csrfHeader.includes('.')) {
      const [nonce, sig] = csrfHeader.split('.');
      const expectedSig = hmacSha256Hex(getSessionSecret(), `${req.auth.sessionId}.${nonce}`).slice(0, 32);
      if (!sig || !timingSafeStringEqual(sig, expectedSig)) {
        return res.status(403).json({
          error: 'CSRF_VALIDATION_FAILED',
          message: 'Session CSRF signature verification failed',
        });
      }
    }
  }
  return next();
}

export function requireRole(...roles: UserRole[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.auth) {
      if (req.sessionAuthError === 'AUTH_SERVICE_UNAVAILABLE') {
        return res.status(503).json({
          error: 'AUTH_SERVICE_UNAVAILABLE',
          message: 'Unable to verify your active session due to a temporary database error. Please retry shortly.',
        });
      }
      if (req.sessionAuthError === 'SESSION_IDLE_EXPIRED') {
        return res.status(401).json({
          error: 'SESSION_IDLE_EXPIRED',
          message: 'You were signed out automatically due to inactivity. Please sign in again.',
        });
      }
      return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Authentication required' });
    }
    if (!roles.includes(req.auth.role)) {
      return res.status(403).json({
        error: 'FORBIDDEN',
        message: 'Insufficient permissions for this operation',
      });
    }
    return next();
  };
}

export function computeAuditEntryHash(params: {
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
}): string {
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
  return sha256Hex(payload);
}

export function writeAuditLog(
  db: Database.Database,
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
): { id: string; entryHash: string } {
  const id = `aud_${crypto.randomUUID().replace(/-/g, '')}`;
  const createdAt = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const metadataJson = JSON.stringify(redactSecrets(params.metadata ?? {}));
  const natureOfChange =
    params.natureOfChange ||
    `${params.action} on ${params.entityType} (${params.entityId})`;

  const lastRow = db
    .prepare('SELECT entry_hash FROM audit_logs ORDER BY rowid DESC LIMIT 1')
    .get() as { entry_hash?: string } | undefined;

  const prevHash = lastRow?.entry_hash && lastRow.entry_hash.length > 0
    ? lastRow.entry_hash
    : 'GENESIS_0000000000000000';

  const entryHash = computeAuditEntryHash({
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

  db.prepare(
    `INSERT INTO audit_logs
       (id, actor_user_id, actor_role, action, entity_type, entity_id, metadata_json, nature_of_change, prev_hash, entry_hash, ip_address, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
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
    createdAt
  );

  return { id, entryHash };
}

export function verifyAuditLogChain(db: Database.Database): {
  valid: boolean;
  totalEntries: number;
  verifiedEntries: number;
  brokenEntryId: string | null;
  brokenReason: 'MISSING_ENTRY_HASH' | 'INVALID_ENTRY_HASH_FORMAT' | 'PREV_HASH_MISMATCH' | 'ENTRY_HASH_MISMATCH' | null;
} {
  const rows = db
    .prepare(
      `SELECT id, actor_user_id, actor_role, action, entity_type, entity_id,
              metadata_json, nature_of_change, prev_hash, entry_hash, ip_address, created_at
       FROM audit_logs
       ORDER BY rowid ASC`
    )
    .all() as Array<{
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
  }>;

  let expectedPrevHash = 'GENESIS_0000000000000000';
  let verifiedEntries = 0;

  for (const row of rows) {
    let brokenReason: 'MISSING_ENTRY_HASH' | 'INVALID_ENTRY_HASH_FORMAT' | 'PREV_HASH_MISMATCH' | 'ENTRY_HASH_MISMATCH' | null = null;
    if (!row.entry_hash) brokenReason = 'MISSING_ENTRY_HASH';
    else if (!/^[a-f0-9]{64}$/i.test(row.entry_hash)) brokenReason = 'INVALID_ENTRY_HASH_FORMAT';
    else if (row.prev_hash !== expectedPrevHash) brokenReason = 'PREV_HASH_MISMATCH';
    if (brokenReason) {
      return { valid: false, totalEntries: rows.length, verifiedEntries, brokenEntryId: row.id, brokenReason };
    }

    const recomputed = computeAuditEntryHash({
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
      };
    }
    expectedPrevHash = row.entry_hash!;
    verifiedEntries += 1;
  }

  return { valid: true, totalEntries: rows.length, verifiedEntries, brokenEntryId: null, brokenReason: null };
}

export function checkHighValueWebAuthnRequirement(
  db: Database.Database,
  auth: AuthenticatedContext | undefined,
  amountStroops: number,
  thresholdStroops = 1_000_000_000 // 100 Pi
): { required: boolean; satisfied: boolean } {
  if (!auth?.sessionId || amountStroops < thresholdStroops) {
    return { required: false, satisfied: true };
  }

  const credCountRow = db
    .prepare('SELECT COUNT(*) as cnt FROM webauthn_credentials WHERE user_id = ?')
    .get(auth.userId) as { cnt: number };

  if (!credCountRow || credCountRow.cnt === 0) {
    return { required: false, satisfied: true };
  }

  const sessionRow = db
    .prepare('SELECT webauthn_verified_at FROM sessions WHERE id = ?')
    .get(auth.sessionId) as { webauthn_verified_at: string | null } | undefined;

  if (!sessionRow?.webauthn_verified_at) {
    return { required: true, satisfied: false };
  }

  const verifiedMs = new Date(sessionRow.webauthn_verified_at.replace(' ', 'T') + 'Z').getTime();
  const withinWindow = Number.isFinite(verifiedMs) && Date.now() - verifiedMs <= 15 * 60 * 1000;
  return { required: true, satisfied: withinWindow };
}


