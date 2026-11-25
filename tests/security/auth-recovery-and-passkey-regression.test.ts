import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { createApiApp } from '../../apps/api/src/app.ts';
import workerEntry from '../../apps/worker/src/index.ts';
import { generateTotpCodeAsync } from '../../apps/worker/src/crypto.ts';
import type { WorkerEnv } from '../../apps/worker/src/types.ts';
import { openConfiguredDatabase } from '../../packages/payment-core/src/db.ts';
import { generateTotpCode } from '../../packages/security/src/crypto.ts';

function createWorkerD1(): { sqlite: Database.Database; d1: D1Database } {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const migrationsDir = path.resolve(process.cwd(), 'database/d1/migrations');
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
  for (const f of files) {
    sqlite.exec(fs.readFileSync(path.join(migrationsDir, f), 'utf8'));
  }

  function makePrepared(sql: string, boundArgs: unknown[] = []): D1PreparedStatement {
    return {
      bind(...values: unknown[]) {
        return makePrepared(sql, values);
      },
      async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
        const row = sqlite.prepare(sql).get(...boundArgs) as Record<string, unknown> | undefined;
        if (!row) return null;
        if (colName) return (row[colName] ?? null) as T | null;
        return row as T;
      },
      async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        const rows = sqlite.prepare(sql).all(...boundArgs) as T[];
        return {
          success: true,
          results: rows,
          meta: {
            duration: 0.1,
            size_after: 0,
            rows_read: rows.length,
            rows_written: 0,
            last_row_id: 0,
            changed_db: false,
            changes: 0,
          },
        };
      },
      async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        const info = sqlite.prepare(sql).run(...boundArgs);
        return {
          success: true,
          results: [] as T[],
          meta: {
            duration: 0.1,
            size_after: 0,
            rows_read: 0,
            rows_written: info.changes,
            last_row_id: Number(info.lastInsertRowid || 0),
            changed_db: info.changes > 0,
            changes: info.changes,
          },
        };
      },
      raw: (async () => sqlite.prepare(sql).raw().all(...boundArgs)) as D1PreparedStatement['raw'],
    };
  }

  const d1: D1Database = {
    prepare: (q: string) => makePrepared(q),
    async batch<T = unknown>(stmts: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      sqlite.exec('BEGIN');
      try {
        const res: D1Result<T>[] = [];
        for (const s of stmts) res.push(await s.run<T>());
        sqlite.exec('COMMIT');
        return res;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
    async exec(q: string) {
      sqlite.exec(q);
      return { count: 1, duration: 0.1 };
    },
    withSession() {
      return d1 as unknown as D1DatabaseSession;
    },
    async dump() {
      return new ArrayBuffer(0);
    },
  };

  return { sqlite, d1 };
}

function makeEnv(d1: D1Database): WorkerEnv {
  return {
    DB: d1,
    ENVIRONMENT: 'development',
    APP_URL: 'https://pi-app.farhanfaiz-author.workers.dev',
    ALLOWED_ORIGINS: 'https://pi-app.farhanfaiz-author.workers.dev',
    WEBAUTHN_RP_ID: 'pi-app.farhanfaiz-author.workers.dev',
    WEBAUTHN_ORIGIN: 'https://pi-app.farhanfaiz-author.workers.dev',
    PI_NETWORK_MODE: 'testnet_sandbox',
    PI_API_BASE_URL: 'https://api.minepi.com/v2',
    SESSION_SECRET: '1'.repeat(64),
    COOKIE_SECRET: '2'.repeat(64),
    WEBHOOK_SIGNING_SECRET: '3'.repeat(64),
    CREDENTIAL_ENCRYPTION_KEY: '4'.repeat(64),
    ENABLE_CUSTODIAL_A2U_PAYOUTS: 'false',
    ENABLE_HIGH_VALUE_PAYMENTS: 'false',
  };
}

function extractCookie(res: Response, name: string): string {
  const headerList =
    typeof (res.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie === 'function'
      ? (res.headers as Headers & { getSetCookie: () => string[] }).getSetCookie()
      : [res.headers.get('set-cookie') || ''];
  for (const h of headerList) {
    const match = h.match(new RegExp(`${name}=[^;,]+`));
    if (match) return match[0];
  }
  return '';
}

function createEs256PasskeyFixture() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const x = Buffer.from(jwk.x!, 'base64url');
  const y = Buffer.from(jwk.y!, 'base64url');
  const cosePublicKey = Buffer.concat([
    Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]),
    x,
    Buffer.from([0x22, 0x58, 0x20]),
    y,
  ]);
  const credId = `cred_${crypto.randomBytes(16).toString('base64url')}`;

  function signAssertion(challenge: string, rpId: string, origin: string, counter: number) {
    const rpIdHash = crypto.createHash('sha256').update(rpId).digest();
    const counterBuf = Buffer.alloc(4);
    counterBuf.writeUInt32BE(counter);
    const authData = Buffer.concat([rpIdHash, Buffer.from([0x05]), counterBuf]);
    const clientDataBytes = Buffer.from(
      JSON.stringify({ type: 'webauthn.get', challenge, origin, crossOrigin: false }),
      'utf8'
    );
    const clientDataHash = crypto.createHash('sha256').update(clientDataBytes).digest();
    const sig = crypto.sign('sha256', Buffer.concat([authData, clientDataHash]), privateKey);

    return {
      id: credId,
      rawId: credId,
      type: 'public-key',
      authenticatorAttachment: 'platform',
      clientExtensionResults: {},
      response: {
        clientDataJSON: clientDataBytes.toString('base64url'),
        authenticatorData: authData.toString('base64url'),
        signature: sig.toString('base64url'),
      },
    };
  }

  return {
    credId,
    publicKeyB64: cosePublicKey.toString('base64'),
    signAssertion,
  };
}

describe('Auth Confirmation, Password Reset, AES-GCM 2FA/Recovery, WebAuthn Passkey & Pi Link Regression Suite', () => {
  it('verifies SQLite 0011_auth_2fa_recovery.sql upgrades 0009->0010 cleanly without data loss', () => {
    const preSqlDb = openConfiguredDatabase(':memory:');
    try {
      const migrationsDir = path.resolve(process.cwd(), 'database/migrations');
      const files = fs
        .readdirSync(migrationsDir)
        .filter((f) => f.endsWith('.sql'))
        .sort((a, b) => parseInt(a, 10) - parseInt(b, 10));

      for (const f of files.filter((name) => parseInt(name, 10) < 10)) {
        preSqlDb.exec(fs.readFileSync(path.join(migrationsDir, f), 'utf8'));
      }

      preSqlDb
        .prepare(
          `INSERT INTO users (id, email, password_hash, role, full_name, email_verified)
           VALUES ('usr_sqlite_legacy', 'sqllegacy@example.com', 'hash_abc', 'BUYER', 'SQLite Legacy', 1)`
        )
        .run();

      preSqlDb.exec(`BEGIN;\n${fs.readFileSync(path.join(migrationsDir, '0010_pi_oauth_and_recovery.sql'), 'utf8')}\nCOMMIT;`);
      preSqlDb.exec(`BEGIN;\n${fs.readFileSync(path.join(migrationsDir, '0011_auth_2fa_recovery.sql'), 'utf8')}\nCOMMIT;`);

      const row = preSqlDb
        .prepare('SELECT email, mfa_pending_secret, mfa_last_used_step, mfa_recovery_codes_json, pi_linked_at FROM users WHERE id = ?')
        .get('usr_sqlite_legacy') as {
        email: string;
        mfa_pending_secret: string | null;
        mfa_last_used_step: number | null;
        mfa_recovery_codes_json: string | null;
        pi_linked_at: string | null;
      };
      expect(row.email).toBe('sqllegacy@example.com');
      expect(row.mfa_pending_secret).toBeNull();
      expect(row.mfa_last_used_step).toBeNull();
      expect(row.mfa_recovery_codes_json).toBeNull();
      expect(row.pi_linked_at).toBeNull();

      const prTable = preSqlDb
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='password_reset_tokens'")
        .get() as { name?: string } | undefined;
      expect(prTable?.name).toBe('password_reset_tokens');
    } finally {
      preSqlDb.close();
    }
  });

  it('enforces confirmPassword, forgot/reset password, encrypted 2FA replay & recovery codes, passkey MFA challenge, and Pi link/unlink parity on Worker+D1', async () => {
    const { sqlite, d1 } = createWorkerD1();
    const env = makeEnv(d1);
    const call = (p: string, init: RequestInit = {}) =>
      workerEntry.fetch(new Request(`https://pi-app.farhanfaiz-author.workers.dev${p}`, init), env, {} as ExecutionContext);

    try {
      // 1. Confirm Password mismatch on /register -> 400 PASSWORD_MISMATCH
      const mismatchReg = await call('/api/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'worker-auth-test@example.com',
          password: 'InitialPassword123!',
          confirmPassword: 'DifferentPassword123!',
          fullName: 'Worker Auth Tester',
          accountType: 'BUYER',
        }),
      });
      expect(mismatchReg.status).toBe(400);
      expect(((await mismatchReg.json()) as { error: string }).error).toBe('PASSWORD_MISMATCH');

      // Successful registration
      const regRes = await call('/api/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'worker-auth-test@example.com',
          password: 'InitialPassword123!',
          confirmPassword: 'InitialPassword123!',
          fullName: 'Worker Auth Tester',
          accountType: 'BUYER',
        }),
      });
      expect(regRes.status).toBe(201);
      const regCookie = extractCookie(regRes, 'ptc_session');
      const regJson = (await regRes.json()) as { user: { id: string }; csrfToken: string };
      const userId = regJson.user.id;

      // Confirm Password mismatch on /change-password
      const mismatchChange = await call('/api/v1/auth/change-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: regCookie, 'X-CSRF-Token': regJson.csrfToken },
        body: JSON.stringify({
          currentPassword: 'InitialPassword123!',
          newPassword: 'UpdatedPassword123!',
          confirmPassword: 'OtherPassword123!',
        }),
      });
      expect(mismatchChange.status).toBe(400);
      expect(((await mismatchChange.json()) as { error: string }).error).toBe('PASSWORD_MISMATCH');

      // 2. Forgot Password non-enumeration + Reset Password confirmPassword + single-use + session revocation
      const unknownForgot = await call('/api/v1/auth/forgot-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'does-not-exist@example.com' }),
      });
      expect(unknownForgot.status).toBe(200);
      const unknownJson = (await unknownForgot.json()) as { requested: boolean; resetTokenPreview?: string };
      expect(unknownJson.requested).toBe(true);
      expect(unknownJson.resetTokenPreview).toBeUndefined();

      const forgotRes = await call('/api/v1/auth/forgot-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'worker-auth-test@example.com' }),
      });
      expect(forgotRes.status).toBe(200);
      const { resetTokenPreview } = (await forgotRes.json()) as { resetTokenPreview: string };
      expect(resetTokenPreview).toBeTruthy();

      const mismatchReset = await call('/api/v1/auth/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: resetTokenPreview,
          newPassword: 'ResetPassword123!',
          confirmPassword: 'WrongConfirm123!',
        }),
      });
      expect(mismatchReset.status).toBe(400);
      expect(((await mismatchReset.json()) as { error: string }).error).toBe('PASSWORD_MISMATCH');

      // Simulate lockout before reset to confirm reset clears lockout counters
      sqlite
        .prepare("UPDATE users SET failed_login_attempts = 5, locked_until = datetime('now', '+15 minutes') WHERE id = ?")
        .run(userId);

      const okReset = await call('/api/v1/auth/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: resetTokenPreview,
          newPassword: 'ResetPassword123!',
          confirmPassword: 'ResetPassword123!',
        }),
      });
      expect(okReset.status).toBe(200);
      expect(((await okReset.json()) as { reset: boolean }).reset).toBe(true);

      // Reusing same reset token fails
      const reuseReset = await call('/api/v1/auth/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: resetTokenPreview,
          newPassword: 'AnotherPassword123!',
          confirmPassword: 'AnotherPassword123!',
        }),
      });
      expect(reuseReset.status).toBe(400);
      expect(((await reuseReset.json()) as { error: string }).error).toBe('INVALID_OR_EXPIRED_RESET_TOKEN');

      // Prior session must have been revoked on password reset
      const revokedMe = await call('/api/v1/auth/me', { headers: { Cookie: regCookie } });
      const revokedMeJson = (await revokedMe.json()) as { authenticated: boolean };
      expect(revokedMeJson.authenticated).toBe(false);

      // Login with new password works immediately (lockout cleared)
      const loginRes = await call('/api/v1/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'worker-auth-test@example.com', password: 'ResetPassword123!' }),
      });
      expect(loginRes.status).toBe(200);
      let sessionCookie = extractCookie(loginRes, 'ptc_session');
      let csrfToken = ((await loginRes.json()) as { csrfToken: string }).csrfToken;

      // 3. AES-256-GCM encrypted 2FA + TOTP step replay guard + 10 single-use hashed recovery codes
      const setupRes = await call('/api/v1/auth/mfa/setup', {
        method: 'POST',
        headers: { Cookie: sessionCookie, 'X-CSRF-Token': csrfToken },
      });
      expect(setupRes.status).toBe(200);
      const { secret, qrCodeDataUrl } = (await setupRes.json()) as { secret: string; qrCodeDataUrl: string };
      expect(qrCodeDataUrl.startsWith('data:image/svg+xml')).toBe(true);

      const dbPending = sqlite
        .prepare('SELECT mfa_pending_secret, mfa_enabled FROM users WHERE id = ?')
        .get(userId) as { mfa_pending_secret: string; mfa_enabled: number };
      expect(dbPending.mfa_pending_secret).toMatch(/^v1\./);
      expect(dbPending.mfa_enabled).toBe(0);

      const stepMinus1Code = await generateTotpCodeAsync(secret, -1);
      const enableRes = await call('/api/v1/auth/mfa/enable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie, 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ code: stepMinus1Code }),
      });
      expect(enableRes.status).toBe(200);
      const enableJson = (await enableRes.json()) as {
        mfaEnabled: boolean;
        recoveryCodes: string[];
        recoveryCodesRemaining: number;
      };
      expect(enableJson.mfaEnabled).toBe(true);
      expect(enableJson.recoveryCodes).toHaveLength(10);
      expect(enableJson.recoveryCodesRemaining).toBe(10);

      const dbActive = sqlite
        .prepare('SELECT mfa_secret, mfa_pending_secret, mfa_recovery_codes_json FROM users WHERE id = ?')
        .get(userId) as { mfa_secret: string; mfa_pending_secret: string | null; mfa_recovery_codes_json: string };
      expect(dbActive.mfa_secret).toMatch(/^v1\./);
      expect(dbActive.mfa_pending_secret).toBeNull();
      expect(dbActive.mfa_recovery_codes_json).not.toContain(enableJson.recoveryCodes[0].replace('-', ''));

      // Replaying the exact same stepMinus1Code at login is rejected cleanly
      const replayLogin = await call('/api/v1/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'worker-auth-test@example.com',
          password: 'ResetPassword123!',
          mfaCode: stepMinus1Code,
        }),
      });
      expect(replayLogin.status).toBe(401);
      expect(((await replayLogin.json()) as { error: string }).error).toBe('MFA_CODE_REPLAYED');

      // Single-use recovery code login succeeds once and decrements remaining codes to 9
      const firstRecovery = enableJson.recoveryCodes[0];
      const recLogin = await call('/api/v1/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'worker-auth-test@example.com',
          password: 'ResetPassword123!',
          recoveryCode: firstRecovery,
        }),
      });
      expect(recLogin.status).toBe(200);
      sessionCookie = extractCookie(recLogin, 'ptc_session');
      const recLoginJson = (await recLogin.json()) as {
        csrfToken: string;
        user: { recoveryCodesRemaining: number };
      };
      csrfToken = recLoginJson.csrfToken;
      expect(recLoginJson.user.recoveryCodesRemaining).toBe(9);

      // Reusing consumed recovery code fails
      const recReuse = await call('/api/v1/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'worker-auth-test@example.com',
          password: 'ResetPassword123!',
          recoveryCode: firstRecovery,
        }),
      });
      expect(recReuse.status).toBe(401);
      expect(((await recReuse.json()) as { error: string }).error).toBe('INVALID_RECOVERY_CODE');

      // Regenerating recovery codes requires step-up and invalidates old batch
      const blockedRegen = await call('/api/v1/auth/mfa/recovery-codes/regenerate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie, 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({}),
      });
      expect(blockedRegen.status).toBe(403);
      expect(((await blockedRegen.json()) as { error: string }).error).toBe('STEP_UP_VERIFICATION_REQUIRED');

      const okRegen = await call('/api/v1/auth/mfa/recovery-codes/regenerate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie, 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ currentPassword: 'ResetPassword123!' }),
      });
      expect(okRegen.status).toBe(200);
      const regenJson = (await okRegen.json()) as { recoveryCodes: string[]; recoveryCodesRemaining: number };
      expect(regenJson.recoveryCodes).toHaveLength(10);
      expect(regenJson.recoveryCodesRemaining).toBe(10);

      // Old unused recovery code from batch 1 is now invalid
      const staleCodeLogin = await call('/api/v1/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'worker-auth-test@example.com',
          password: 'ResetPassword123!',
          recoveryCode: enableJson.recoveryCodes[1],
        }),
      });
      expect(staleCodeLogin.status).toBe(401);

      // 4. WebAuthn malformed payload + Passkey login after logout + Passkey MFA_REQUIRED mfaChallengeToken
      const badPasskeyPayload = await call('/api/v1/auth/webauthn/login/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challengeId: 'wac_123456', response: {} }),
      });
      expect(badPasskeyPayload.status).toBe(400);
      expect(((await badPasskeyPayload.json()) as { error: string }).error).toBe('INVALID_WEBAUTHN_RESPONSE');

      const passkeyFixture = createEs256PasskeyFixture();
      sqlite
        .prepare(
          `INSERT INTO webauthn_credentials (id, user_id, credential_id, public_key_b64, counter, transports_json, device_label)
           VALUES ('wak_worker_es256', ?, ?, ?, 0, '["internal"]', 'Test Fixture TouchID')`
        )
        .run(userId, passkeyFixture.credId, passkeyFixture.publicKeyB64);

      // Logout cleanly
      await call('/api/v1/auth/logout', {
        method: 'POST',
        headers: { Cookie: sessionCookie, 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ reason: 'MANUAL' }),
      });

      const passkeyOpt = await call('/api/v1/auth/webauthn/login/options', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'worker-auth-test@example.com' }),
      });
      expect(passkeyOpt.status).toBe(200);
      const { challengeId, options } = (await passkeyOpt.json()) as {
        challengeId: string;
        options: { challenge: string; rpId: string };
      };

      const assertion = passkeyFixture.signAssertion(
        options.challenge,
        options.rpId,
        'https://pi-app.farhanfaiz-author.workers.dev',
        1
      );

      // Because 2FA is active, Passkey login without TOTP returns 401 MFA_REQUIRED with mfaChallengeToken
      const passkeyMfaChallenge = await call('/api/v1/auth/webauthn/login/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challengeId, response: assertion }),
      });
      expect(passkeyMfaChallenge.status).toBe(401);
      const passkeyChallengeJson = (await passkeyMfaChallenge.json()) as {
        error: string;
        mfaChallengeToken?: string;
      };
      expect(passkeyChallengeJson.error).toBe('MFA_REQUIRED');
      expect(passkeyChallengeJson.mfaChallengeToken).toBeTruthy();

      // Finish Passkey login via mfaChallengeToken + recovery code
      const passkeyComplete = await call('/api/v1/auth/webauthn/login/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mfaChallengeToken: passkeyChallengeJson.mfaChallengeToken,
          recoveryCode: regenJson.recoveryCodes[0],
        }),
      });
      expect(passkeyComplete.status).toBe(200);
      sessionCookie = extractCookie(passkeyComplete, 'ptc_session');
      csrfToken = ((await passkeyComplete.json()) as { csrfToken: string }).csrfToken;
      expect(sessionCookie).toMatch(/^ptc_session=/);

      // Replaying mfaChallengeToken fails
      const replayChallenge = await call('/api/v1/auth/webauthn/login/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mfaChallengeToken: passkeyChallengeJson.mfaChallengeToken,
          recoveryCode: regenJson.recoveryCodes[1],
        }),
      });
      expect(replayChallenge.status).toBe(401);

      // 5. Pi OAuth mode: 'link' keeping email+password + Pi MFA Challenge + /pi-unlink lockout protection
      // Make session look > 15m old to verify step-up password enforcement on /pi-oauth/start mode='link'
      sqlite
        .prepare("UPDATE sessions SET created_at = datetime('now', '-30 minutes'), webauthn_verified_at = NULL WHERE user_id = ?")
        .run(userId);

      const blockedLinkStart = await call('/api/v1/auth/pi-oauth/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie, 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ mode: 'link' }),
      });
      expect(blockedLinkStart.status).toBe(403);
      expect(((await blockedLinkStart.json()) as { error: string }).error).toBe('STEP_UP_VERIFICATION_REQUIRED');

      const okLinkStart = await call('/api/v1/auth/pi-oauth/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie, 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ mode: 'link', reauthPassword: 'ResetPassword123!' }),
      });
      expect(okLinkStart.status).toBe(200);
      const linkStateCookie = extractCookie(okLinkStart, 'ptc_pi_oauth_state');
      const { state: linkState } = (await okLinkStart.json()) as { state: string };

      const linkCb = await call('/api/v1/auth/pi-oauth/callback', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `${sessionCookie}; ${linkStateCookie}`,
          'X-CSRF-Token': csrfToken,
        },
        body: JSON.stringify({ accessToken: 'pi_sandbox_token_worker_link_01', state: linkState }),
      });
      expect(linkCb.status).toBe(200);
      const linkCbJson = (await linkCb.json()) as {
        linked: boolean;
        user: { email: string; hasPassword: boolean; piUid: string; piUsername: string };
      };
      expect(linkCbJson.linked).toBe(true);
      expect(linkCbJson.user.email).toBe('worker-auth-test@example.com');
      expect(linkCbJson.user.hasPassword).toBe(true);
      expect(linkCbJson.user.piUid).toBeTruthy();

      // Now sign out and sign in via Pi OAuth -> returns MFA_REQUIRED with mfaChallengeToken, then complete step 2
      const piStart = await call('/api/v1/auth/pi-oauth/start', { method: 'POST' });
      const piStateCookie = extractCookie(piStart, 'ptc_pi_oauth_state');
      const { state: piState } = (await piStart.json()) as { state: string };

      const piMfaStep1 = await call('/api/v1/auth/pi-oauth/callback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: piStateCookie },
        body: JSON.stringify({ accessToken: 'pi_sandbox_token_worker_link_01', state: piState }),
      });
      expect(piMfaStep1.status).toBe(401);
      const piStep1Json = (await piMfaStep1.json()) as { error: string; mfaChallengeToken?: string };
      expect(piStep1Json.error).toBe('MFA_REQUIRED');
      expect(piStep1Json.mfaChallengeToken).toBeTruthy();

      const piMfaStep2 = await call('/api/v1/auth/pi-oauth/callback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mfaChallengeToken: piStep1Json.mfaChallengeToken,
          recoveryCode: regenJson.recoveryCodes[2],
        }),
      });
      expect(piMfaStep2.status).toBe(200);
      sessionCookie = extractCookie(piMfaStep2, 'ptc_session');
      csrfToken = ((await piMfaStep2.json()) as { csrfToken: string }).csrfToken;

      // Disable 2FA cleanly using currentPassword + recoveryCode
      const disableMfa = await call('/api/v1/auth/mfa/disable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie, 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({
          currentPassword: 'ResetPassword123!',
          recoveryCode: regenJson.recoveryCodes[3],
        }),
      });
      expect(disableMfa.status).toBe(200);
      expect(((await disableMfa.json()) as { mfaEnabled: boolean }).mfaEnabled).toBe(false);

      // Unlink Pi succeeds when password/passkey exists + step-up confirmed
      const unlinkOk = await call('/api/v1/auth/pi-unlink', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie, 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ currentPassword: 'ResetPassword123!' }),
      });
      expect(unlinkOk.status).toBe(200);
      expect(((await unlinkOk.json()) as { unlinked: boolean }).unlinked).toBe(true);

      // 6. Passwordless Pi-only buyer cannot unlink last auth method until setting a password
      const piOnlyStart = await call('/api/v1/auth/pi-oauth/start', { method: 'POST' });
      const piOnlyStateCookie = extractCookie(piOnlyStart, 'ptc_pi_oauth_state');
      const { state: piOnlyState } = (await piOnlyStart.json()) as { state: string };
      const piOnlyCb = await call('/api/v1/auth/pi-oauth/callback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: piOnlyStateCookie },
        body: JSON.stringify({ accessToken: 'pi_sandbox_token_worker_pionly_99', state: piOnlyState }),
      });
      expect(piOnlyCb.status).toBe(200);
      const piOnlyCookie = extractCookie(piOnlyCb, 'ptc_session');
      const piOnlyCsrf = ((await piOnlyCb.json()) as { csrfToken: string }).csrfToken;

      const blockedUnlink = await call('/api/v1/auth/pi-unlink', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: piOnlyCookie, 'X-CSRF-Token': piOnlyCsrf },
        body: JSON.stringify({}),
      });
      expect(blockedUnlink.status).toBe(400);
      expect(((await blockedUnlink.json()) as { error: string }).error).toBe('CANNOT_UNLINK_LAST_AUTH_METHOD');
    } finally {
      sqlite.close();
    }
  });

  it('enforces confirmPassword, forgot/reset password, 2FA replay & recovery codes, passkey login & Pi link/unlink parity on Express+SQLite', async () => {
    const db = openConfiguredDatabase(':memory:');
    const { app } = createApiApp({ db });
    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    try {
      // 1. Register + confirmPassword mismatch check
      const badReg = await fetch(`${baseUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'express-auth@example.com',
          password: 'ExpressPassword123!',
          confirmPassword: 'WrongPassword123!',
          fullName: 'Express Auth Tester',
          accountType: 'BUYER',
        }),
      });
      expect(badReg.status).toBe(400);
      expect(((await badReg.json()) as { error: string }).error).toBe('PASSWORD_MISMATCH');

      const regRes = await fetch(`${baseUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'express-auth@example.com',
          password: 'ExpressPassword123!',
          confirmPassword: 'ExpressPassword123!',
          fullName: 'Express Auth Tester',
          accountType: 'BUYER',
        }),
      });
      expect(regRes.status).toBe(201);
      const regCookie = extractCookie(regRes, 'ptc_session');
      const regJson = (await regRes.json()) as { user: { id: string }; csrfToken: string };
      const userId = regJson.user.id;

      // 2. Forgot/Reset password
      const forgotRes = await fetch(`${baseUrl}/api/v1/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'express-auth@example.com' }),
      });
      const { resetTokenPreview } = (await forgotRes.json()) as { resetTokenPreview: string };

      const resetRes = await fetch(`${baseUrl}/api/v1/auth/reset-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: resetTokenPreview,
          newPassword: 'ExpressReset123!',
          confirmPassword: 'ExpressReset123!',
        }),
      });
      expect(resetRes.status).toBe(200);

      // Old session revoked
      const meOld = await fetch(`${baseUrl}/api/v1/auth/me`, { headers: { Cookie: regCookie } });
      expect(((await meOld.json()) as { authenticated: boolean }).authenticated).toBe(false);

      // Login with new password
      const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'express-auth@example.com', password: 'ExpressReset123!' }),
      });
      expect(loginRes.status).toBe(200);
      let sessionCookie = extractCookie(loginRes, 'ptc_session');
      let csrfToken = ((await loginRes.json()) as { csrfToken: string }).csrfToken;

      // 3. Setup + Enable 2FA + Replay prevention + Recovery codes
      const setupRes = await fetch(`${baseUrl}/api/v1/auth/mfa/setup`, {
        method: 'POST',
        headers: { Cookie: sessionCookie, 'X-CSRF-Token': csrfToken },
      });
      const { secret } = (await setupRes.json()) as { secret: string };

      const stepMinus1Code = generateTotpCode(secret, -1);
      const enableRes = await fetch(`${baseUrl}/api/v1/auth/mfa/enable`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie, 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ code: stepMinus1Code }),
      });
      expect(enableRes.status).toBe(200);
      const enableJson = (await enableRes.json()) as { recoveryCodes: string[]; recoveryCodesRemaining: number };
      expect(enableJson.recoveryCodes).toHaveLength(10);

      const mfaDbRow = db
        .prepare('SELECT mfa_secret FROM users WHERE id = ?')
        .get(userId) as { mfa_secret: string };
      expect(mfaDbRow.mfa_secret).toMatch(/^v1\./);

      const replayRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'express-auth@example.com',
          password: 'ExpressReset123!',
          mfaCode: stepMinus1Code,
        }),
      });
      expect(replayRes.status).toBe(401);
      expect(((await replayRes.json()) as { error: string }).error).toBe('MFA_CODE_REPLAYED');

      // 4. WebAuthn malformed payload + Passkey login after logout + Passkey MFA_REQUIRED mfaChallengeToken
      const badPasskey = await fetch(`${baseUrl}/api/v1/auth/webauthn/login/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challengeId: 'wac_123456', response: {} }),
      });
      expect(badPasskey.status).toBe(400);
      expect(((await badPasskey.json()) as { error: string }).error).toBe('INVALID_WEBAUTHN_RESPONSE');

      const passkeyFixture = createEs256PasskeyFixture();
      db.prepare(
        `INSERT INTO webauthn_credentials (id, user_id, credential_id, public_key_b64, counter, transports_json, device_label)
         VALUES ('wak_express_es256', ?, ?, ?, 0, '["internal"]', 'Express TouchID')`
      ).run(userId, passkeyFixture.credId, passkeyFixture.publicKeyB64);

      await fetch(`${baseUrl}/api/v1/auth/logout`, {
        method: 'POST',
        headers: { Cookie: sessionCookie, 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ reason: 'MANUAL' }),
      });

      const optRes = await fetch(`${baseUrl}/api/v1/auth/webauthn/login/options`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'express-auth@example.com' }),
      });
      expect(optRes.status).toBe(200);
      const { challengeId, options } = (await optRes.json()) as {
        challengeId: string;
        options: { challenge: string; rpId: string };
      };

      const assertion = passkeyFixture.signAssertion(options.challenge, options.rpId, baseUrl, 1);
      const step1 = await fetch(`${baseUrl}/api/v1/auth/webauthn/login/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challengeId, response: assertion }),
      });
      expect(step1.status).toBe(401);
      const step1Json = (await step1.json()) as { error: string; mfaChallengeToken: string };
      expect(step1Json.error).toBe('MFA_REQUIRED');

      const step2 = await fetch(`${baseUrl}/api/v1/auth/webauthn/login/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mfaChallengeToken: step1Json.mfaChallengeToken,
          recoveryCode: enableJson.recoveryCodes[0],
        }),
      });
      expect(step2.status).toBe(200);
      sessionCookie = extractCookie(step2, 'ptc_session');
      csrfToken = ((await step2.json()) as { csrfToken: string }).csrfToken;

      // 5. Pi OAuth link + Pi MFA challenge + lockout protection
      const linkStart = await fetch(`${baseUrl}/api/v1/auth/pi-oauth/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie, 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ mode: 'link' }),
      });
      expect(linkStart.status).toBe(200);
      const linkStateCookie = extractCookie(linkStart, 'ptc_pi_oauth_state');
      const { state: linkState } = (await linkStart.json()) as { state: string };

      const linkCb = await fetch(`${baseUrl}/api/v1/auth/pi-oauth/callback`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `${sessionCookie}; ${linkStateCookie}`,
          'X-CSRF-Token': csrfToken,
        },
        body: JSON.stringify({ accessToken: 'pi_sandbox_token_express_link_01', state: linkState }),
      });
      expect(linkCb.status).toBe(200);

      // Sign in via Pi OAuth with 2FA enabled -> MFA_REQUIRED + mfaChallengeToken -> finish step 2
      const piStart = await fetch(`${baseUrl}/api/v1/auth/pi-oauth/start`, { method: 'POST' });
      const piStateCookie = extractCookie(piStart, 'ptc_pi_oauth_state');
      const { state: piState } = (await piStart.json()) as { state: string };

      const piStep1 = await fetch(`${baseUrl}/api/v1/auth/pi-oauth/callback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: piStateCookie },
        body: JSON.stringify({ accessToken: 'pi_sandbox_token_express_link_01', state: piState }),
      });
      expect(piStep1.status).toBe(401);
      const piStep1Json = (await piStep1.json()) as { error: string; mfaChallengeToken: string };
      expect(piStep1Json.error).toBe('MFA_REQUIRED');

      const piStep2 = await fetch(`${baseUrl}/api/v1/auth/pi-oauth/callback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mfaChallengeToken: piStep1Json.mfaChallengeToken,
          recoveryCode: enableJson.recoveryCodes[1],
        }),
      });
      expect(piStep2.status).toBe(200);
      sessionCookie = extractCookie(piStep2, 'ptc_session');
      csrfToken = ((await piStep2.json()) as { csrfToken: string }).csrfToken;

      // Regenerate recovery codes + disable 2FA + unlink Pi
      const regenRes = await fetch(`${baseUrl}/api/v1/auth/mfa/recovery-codes/regenerate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie, 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ currentPassword: 'ExpressReset123!' }),
      });
      expect(regenRes.status).toBe(200);
      const regenJson = (await regenRes.json()) as { recoveryCodes: string[] };

      const disableRes = await fetch(`${baseUrl}/api/v1/auth/mfa/disable`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie, 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({
          currentPassword: 'ExpressReset123!',
          recoveryCode: regenJson.recoveryCodes[0],
        }),
      });
      expect(disableRes.status).toBe(200);

      const unlinkRes = await fetch(`${baseUrl}/api/v1/auth/pi-unlink`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie, 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ currentPassword: 'ExpressReset123!' }),
      });
      expect(unlinkRes.status).toBe(200);

      // Verify /pi-verify and lockout protection for passwordless Pi buyer
      const piOnlyStart = await fetch(`${baseUrl}/api/v1/auth/pi-oauth/start`, { method: 'POST' });
      const piOnlyStateCookie = extractCookie(piOnlyStart, 'ptc_pi_oauth_state');
      const { state: piOnlyState } = (await piOnlyStart.json()) as { state: string };
      const piOnlyCb = await fetch(`${baseUrl}/api/v1/auth/pi-oauth/callback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: piOnlyStateCookie },
        body: JSON.stringify({ accessToken: 'pi_sandbox_token_express_pionly_88', state: piOnlyState }),
      });
      expect(piOnlyCb.status).toBe(200);
      const piOnlyCookie = extractCookie(piOnlyCb, 'ptc_session');
      const piOnlyCsrf = ((await piOnlyCb.json()) as { csrfToken: string }).csrfToken;

      const blockedUnlink = await fetch(`${baseUrl}/api/v1/auth/pi-unlink`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: piOnlyCookie, 'X-CSRF-Token': piOnlyCsrf },
        body: JSON.stringify({}),
      });
      expect(blockedUnlink.status).toBe(400);
      expect(((await blockedUnlink.json()) as { error: string }).error).toBe('CANNOT_UNLINK_LAST_AUTH_METHOD');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    }
  });
});
