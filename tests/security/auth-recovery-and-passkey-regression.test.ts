import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { createApiApp } from '../../apps/api/src/app.ts';
import workerEntry from '../../apps/worker/src/index.ts';
import { decryptSecretAsync, encryptSecretAsync, generateTotpCodeAsync } from '../../apps/worker/src/crypto.ts';
import type { WorkerEnv } from '../../apps/worker/src/types.ts';
import { openConfiguredDatabase } from '../../packages/payment-core/src/db.ts';
import { decryptSecret, encryptSecret, generateTotpCode } from '../../packages/security/src/crypto.ts';

function createWorkerD1(maxMigrationNumber?: number): { sqlite: Database.Database; d1: D1Database } {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const migrationsDir = path.resolve(process.cwd(), 'database/d1/migrations');
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .filter((f) => (maxMigrationNumber === undefined ? true : parseInt(f, 10) <= maxMigrationNumber))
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
    env.ENVIRONMENT = 'production';
    env.APP_URL = 'https://testnet.pi-trade-connect.site';
    env.RESEND_API_KEY = 'test_resend_key';
    env.EMAIL_FROM = 'TRADE CONNECT PI <no-reply@pi-trade-connect.site>';
    let resetTokenFromEmail = '';
    let verificationTokenFromEmail = '';
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === 'https://api.resend.com/emails') {
        const payload = JSON.parse(String(init?.body)) as { text: string };
        const resetLink = payload.text.match(/https:\/\/\S+/);
        if (resetLink) {
          const emailUrl = new URL(resetLink[0]);
          const emailParams = new URLSearchParams(emailUrl.hash.replace(/^#/, ''));
          resetTokenFromEmail = emailParams.get('resetPassword') || emailUrl.searchParams.get('resetPassword') || resetTokenFromEmail;
          verificationTokenFromEmail = emailParams.get('verifyEmail') || emailUrl.searchParams.get('verifyEmail') || verificationTokenFromEmail;
        }
        return new Response(JSON.stringify({ id: 'test_email_delivery' }), { status: 200 });
      }
      throw new Error(`Unexpected external fetch in auth regression test: ${String(input)}`);
    });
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
      expect(regRes.headers.get('set-cookie')).toBeNull();
      const regJson = (await regRes.json()) as { user: { id: string }; verificationRequired: boolean };
      const userId = regJson.user.id;
      expect(regJson.verificationRequired).toBe(true);
      const unverifiedLogin = await call('/api/v1/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'worker-auth-test@example.com', password: 'InitialPassword123!' }),
      });
      expect(unverifiedLogin.status).toBe(403);
      expect(((await unverifiedLogin.json()) as { error: string }).error).toBe('EMAIL_NOT_VERIFIED');
      expect(verificationTokenFromEmail).toBeTruthy();
      const resendVerification = await call('/api/v1/auth/resend-verification', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'worker-auth-test@example.com' }),
      });
      expect(resendVerification.status).toBe(200);
      expect(((await resendVerification.json()) as { requested: boolean }).requested).toBe(true);
      expect(verificationTokenFromEmail).toBeTruthy();
      const verifiedEmail = await call('/api/v1/auth/verify-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: verificationTokenFromEmail }),
      });
      expect(verifiedEmail.status).toBe(200);
      expect(((await verifiedEmail.json()) as { verified: boolean }).verified).toBe(true);
      const initialLogin = await call('/api/v1/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'worker-auth-test@example.com', password: 'InitialPassword123!' }),
      });
      expect(initialLogin.status).toBe(200);
      const regCookie = extractCookie(initialLogin, 'ptc_session');
      const regLoginJson = (await initialLogin.json()) as { csrfToken: string };
      // Continue the remaining regression checks in the normal local harness mode;
      // the production-mode verification boundary was exercised above.
      env.ENVIRONMENT = 'development';

      // Confirm Password mismatch on /change-password
      const mismatchChange = await call('/api/v1/auth/change-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: regCookie, 'X-CSRF-Token': regLoginJson.csrfToken },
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
      const forgotJson = (await forgotRes.json()) as { emailDeliveryConfigured: boolean; resetTokenPreview?: string };
      expect(forgotJson.resetTokenPreview).toBeUndefined();
      expect(forgotJson.emailDeliveryConfigured).toBe(true);
      const resetToken = resetTokenFromEmail;
      expect(resetToken).toBeTruthy();

      const mismatchReset = await call('/api/v1/auth/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: resetToken,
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
          token: resetToken,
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
          token: resetToken,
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

      // Parallel logins using one TOTP time-step must issue only one session.
      const concurrentTotpCode = await generateTotpCodeAsync(secret, 0);
      const concurrentTotpLogins = await Promise.all([
        call('/api/v1/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: 'worker-auth-test@example.com',
            password: 'ResetPassword123!',
            mfaCode: concurrentTotpCode,
          }),
        }),
        call('/api/v1/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: 'worker-auth-test@example.com',
            password: 'ResetPassword123!',
            mfaCode: concurrentTotpCode,
          }),
        }),
      ]);
      expect(concurrentTotpLogins.map((res) => res.status).sort()).toEqual([200, 401]);
      const concurrentTotpRejected = concurrentTotpLogins.find((res) => res.status === 401)!;
      expect(((await concurrentTotpRejected.json()) as { error: string }).error).toBe('MFA_CODE_REPLAYED');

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

      // Concurrent reuse of a single recovery code must allow only one login.
      const firstRecovery = enableJson.recoveryCodes[0];
      const concurrentRecoveryLogins = await Promise.all([
        call('/api/v1/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: 'worker-auth-test@example.com',
            password: 'ResetPassword123!',
            recoveryCode: firstRecovery,
          }),
        }),
        call('/api/v1/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: 'worker-auth-test@example.com',
            password: 'ResetPassword123!',
            recoveryCode: firstRecovery,
          }),
        }),
      ]);
      expect(concurrentRecoveryLogins.map((res) => res.status).sort()).toEqual([200, 401]);
      const concurrentRecoveryRejected = concurrentRecoveryLogins.find((res) => res.status === 401)!;
      expect(((await concurrentRecoveryRejected.json()) as { error: string }).error).toBe('INVALID_RECOVERY_CODE');

      // A different unused recovery code must still authenticate.
      const recLogin = await call('/api/v1/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'worker-auth-test@example.com',
          password: 'ResetPassword123!',
          recoveryCode: enableJson.recoveryCodes[1],
        }),
      });
      expect(recLogin.status).toBe(200);
      sessionCookie = extractCookie(recLogin, 'ptc_session');
      const recLoginJson = (await recLogin.json()) as {
        csrfToken: string;
        user: { recoveryCodesRemaining: number };
      };
      csrfToken = recLoginJson.csrfToken;
      expect(recLoginJson.user.recoveryCodesRemaining).toBe(8);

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
      vi.unstubAllGlobals();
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

  it('fails closed in production when CREDENTIAL_ENCRYPTION_KEY is missing or placeholder in Worker & Express crypto', async () => {
    await expect(
      encryptSecretAsync('top-secret-totp', { ENVIRONMENT: 'production' })
    ).rejects.toThrow(/CREDENTIAL_ENCRYPTION_KEY_REQUIRED/);
    await expect(
      encryptSecretAsync('top-secret-totp', {
        ENVIRONMENT: 'production',
        CREDENTIAL_ENCRYPTION_KEY: 'replace-with-random-64-hex',
        WEBHOOK_SIGNING_SECRET: 'fallback-should-not-be-used-in-production-1234',
      })
    ).rejects.toThrow(/CREDENTIAL_ENCRYPTION_KEY_REQUIRED/);

    const encryptedWorker = await encryptSecretAsync('top-secret-totp', {
      ENVIRONMENT: 'production',
      CREDENTIAL_ENCRYPTION_KEY: 'a'.repeat(64),
    });
    expect(encryptedWorker).toMatch(/^v1\./);
    expect(
      await decryptSecretAsync(encryptedWorker, {
        ENVIRONMENT: 'production',
        CREDENTIAL_ENCRYPTION_KEY: 'a'.repeat(64),
      })
    ).toBe('top-secret-totp');

    const prevNodeEnv = process.env.NODE_ENV;
    const prevKey = process.env.CREDENTIAL_ENCRYPTION_KEY;
    try {
      process.env.NODE_ENV = 'production';
      delete process.env.CREDENTIAL_ENCRYPTION_KEY;
      expect(() => encryptSecret('top-secret-node')).toThrow(/CREDENTIAL_ENCRYPTION_KEY_REQUIRED/);

      process.env.CREDENTIAL_ENCRYPTION_KEY = 'b'.repeat(64);
      const encryptedNode = encryptSecret('top-secret-node');
      expect(encryptedNode).toMatch(/^v1\./);
      expect(decryptSecret(encryptedNode)).toBe('top-secret-node');
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevKey === undefined) delete process.env.CREDENTIAL_ENCRYPTION_KEY;
      else process.env.CREDENTIAL_ENCRYPTION_KEY = prevKey;
    }
  });

  it('survives pre-0011 D1 schema for core auth/me/login/passkey/pi-sdk-login while returning 503 DATABASE_MIGRATION_REQUIRED on 0011-only routes', async () => {
    const { sqlite, d1 } = createWorkerD1(10);
    const env = makeEnv(d1);
    const call = (p: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (!headers.has('cf-connecting-ip')) headers.set('cf-connecting-ip', '198.51.100.11');
      return workerEntry.fetch(
        new Request(`https://pi-app.farhanfaiz-author.workers.dev${p}`, { ...init, headers }),
        env,
        {
          waitUntil: () => {},
          passThroughOnException: () => {},
        } as unknown as ExecutionContext
      );
    };

    try {
      const regRes = await call('/api/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'pre0011@example.com',
          password: 'PreMigration123!',
          confirmPassword: 'PreMigration123!',
          fullName: 'Pre Migration Buyer',
          accountType: 'BUYER',
        }),
      });
      expect(regRes.status).toBe(201);
      const regCookie = extractCookie(regRes, 'ptc_session');
      const { user, csrfToken } = (await regRes.json()) as { user: { id: string }; csrfToken: string };

      const meRes = await call('/api/v1/auth/me', { headers: { Cookie: regCookie } });
      expect(meRes.status).toBe(200);
      expect(((await meRes.json()) as { authenticated: boolean }).authenticated).toBe(true);

      const passkeyFixture = createEs256PasskeyFixture();
      sqlite
        .prepare(
          `INSERT INTO webauthn_credentials (id, user_id, credential_id, public_key_b64, counter, transports_json, device_label)
           VALUES ('wak_pre0011', ?, ?, ?, 0, '["internal"]', 'TouchID')`
        )
        .run(user.id, passkeyFixture.credId, passkeyFixture.publicKeyB64);

      const passkeyOpt = await call('/api/v1/auth/webauthn/login/options', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'pre0011@example.com' }),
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
      const passkeyVerify = await call('/api/v1/auth/webauthn/login/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challengeId, response: assertion }),
      });
      expect(passkeyVerify.status).toBe(200);

      const sdkLoginRes = await call('/api/v1/auth/pi-sdk-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accessToken: 'pi_sandbox_token_pre0011_buyer' }),
      });
      expect(sdkLoginRes.status).toBe(200);

      const forgotRes = await call('/api/v1/auth/forgot-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'pre0011@example.com' }),
      });
      expect(forgotRes.status).toBe(503);
      expect(((await forgotRes.json()) as { error: string }).error).toBe('DATABASE_MIGRATION_REQUIRED');

      const mfaSetupRes = await call('/api/v1/auth/mfa/setup', {
        method: 'POST',
        headers: { Cookie: regCookie, 'X-CSRF-Token': csrfToken },
      });
      expect(mfaSetupRes.status).toBe(503);
      expect(((await mfaSetupRes.json()) as { error: string }).error).toBe('DATABASE_MIGRATION_REQUIRED');
    } finally {
      sqlite.close();
    }
  });

  it('supports Pi Browser SDK login on Worker & Express, enforces privileged auth boundaries, 2FA mfaChallengeToken replay protection, COOP headers, and WebAuthn UTC lockout', async () => {
    const { sqlite, d1 } = createWorkerD1();
    const env = makeEnv(d1);
    const call = (p: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (!headers.has('cf-connecting-ip')) headers.set('cf-connecting-ip', '198.51.100.12');
      return workerEntry.fetch(
        new Request(`https://pi-app.farhanfaiz-author.workers.dev${p}`, { ...init, headers }),
        env,
        {
          waitUntil: () => {},
          passThroughOnException: () => {},
        } as unknown as ExecutionContext
      );
    };

    const db = openConfiguredDatabase(':memory:');
    const { app } = createApiApp({ db });
    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    try {
      // 1. COOP header + forgot/reset confirmPassword parity
      const workerHealth = await call('/api/v1/health');
      expect(workerHealth.headers.get('cross-origin-opener-policy')).toBe('same-origin-allow-popups');
      const expressHealth = await fetch(`${baseUrl}/api/v1/health`);
      expect(expressHealth.headers.get('cross-origin-opener-policy')).toBe('same-origin-allow-popups');

      const missingConfirmReset = await call('/api/v1/auth/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: '0'.repeat(64), newPassword: 'ValidPassword123!' }),
      });
      expect(missingConfirmReset.status).toBe(400);

      const forgotWorker = await call('/api/v1/auth/forgot-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'nobody@example.com' }),
      });
      expect(forgotWorker.status).toBe(200);
      expect(((await forgotWorker.json()) as { emailDeliveryConfigured: boolean }).emailDeliveryConfigured).toBe(false);

      // 2. Worker /pi-sdk-login creates BUYER + cookie + blocks privileged + handles 2FA challenge single-use
      const workerSdk = await call('/api/v1/auth/pi-sdk-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accessToken: 'pi_sandbox_token_worker_sdk_01' }),
      });
      expect(workerSdk.status).toBe(200);
      expect(extractCookie(workerSdk, 'ptc_session')).toMatch(/^ptc_session=/);
      const workerSdkJson = (await workerSdk.json()) as {
        user: { id: string; role: string };
        csrfToken: string;
        authMethod: string;
      };
      expect(workerSdkJson.user.role).toBe('BUYER');
      expect(workerSdkJson.authMethod).toBe('pi_sdk');

      // WebAuthn UTC lockout test without 'Z' suffix on locked_until
      const buyerPasskey = createEs256PasskeyFixture();
      sqlite
        .prepare(
          `INSERT INTO webauthn_credentials (id, user_id, credential_id, public_key_b64, counter, transports_json, device_label)
           VALUES ('wak_lockout', ?, ?, ?, 0, '["internal"]', 'Lockout Key')`
        )
        .run(workerSdkJson.user.id, buyerPasskey.credId, buyerPasskey.publicKeyB64);

      sqlite
        .prepare("UPDATE users SET locked_until = datetime('now', '+5 minutes') WHERE id = ?")
        .run(workerSdkJson.user.id);

      const lockedOpt = await call('/api/v1/auth/webauthn/login/options', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const lockedOptJson = (await lockedOpt.json()) as {
        challengeId: string;
        options: { challenge: string; rpId: string };
      };
      const lockedVerify = await call('/api/v1/auth/webauthn/login/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          challengeId: lockedOptJson.challengeId,
          response: buyerPasskey.signAssertion(
            lockedOptJson.options.challenge,
            lockedOptJson.options.rpId,
            'https://pi-app.farhanfaiz-author.workers.dev',
            1
          ),
        }),
      });
      expect(lockedVerify.status).toBe(429);
      expect(((await lockedVerify.json()) as { error: string }).error).toBe('ACCOUNT_TEMPORARILY_LOCKED');

      // Unlock and test privileged guard on /pi-sdk-login
      sqlite.prepare('UPDATE users SET locked_until = NULL WHERE id = ?').run(workerSdkJson.user.id);
      sqlite.prepare("UPDATE users SET role = 'MERCHANT' WHERE id = ?").run(workerSdkJson.user.id);
      const blockedMerchantSdk = await call('/api/v1/auth/pi-sdk-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accessToken: 'pi_sandbox_token_worker_sdk_01' }),
      });
      expect(blockedMerchantSdk.status).toBe(403);
      expect(((await blockedMerchantSdk.json()) as { error: string }).error).toBe('PRIVILEGED_AUTH_REQUIRED');

      // Restore BUYER and enable MFA on /pi-sdk-login
      sqlite.prepare("UPDATE users SET role = 'BUYER' WHERE id = ?").run(workerSdkJson.user.id);
      const cookie = extractCookie(workerSdk, 'ptc_session');
      const mfaSetup = await call('/api/v1/auth/mfa/setup', {
        method: 'POST',
        headers: { Cookie: cookie, 'X-CSRF-Token': workerSdkJson.csrfToken },
      });
      const { secret } = (await mfaSetup.json()) as { secret: string };
      const totp1 = await generateTotpCodeAsync(secret, -1);
      const enableMfa = await call('/api/v1/auth/mfa/enable', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookie,
          'X-CSRF-Token': workerSdkJson.csrfToken,
        },
        body: JSON.stringify({ code: totp1 }),
      });
      const { recoveryCodes } = (await enableMfa.json()) as { recoveryCodes: string[] };

      const sdkMfaStep1 = await call('/api/v1/auth/pi-sdk-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accessToken: 'pi_sandbox_token_worker_sdk_01' }),
      });
      expect(sdkMfaStep1.status).toBe(401);
      const sdkStep1Json = (await sdkMfaStep1.json()) as { error: string; mfaChallengeToken: string };
      expect(sdkStep1Json.error).toBe('MFA_REQUIRED');

      const sdkMfaStep2 = await call('/api/v1/auth/pi-sdk-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mfaChallengeToken: sdkStep1Json.mfaChallengeToken,
          recoveryCode: recoveryCodes[0],
        }),
      });
      expect(sdkMfaStep2.status).toBe(200);

      const sdkMfaReplay = await call('/api/v1/auth/pi-sdk-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mfaChallengeToken: sdkStep1Json.mfaChallengeToken,
          recoveryCode: recoveryCodes[1],
        }),
      });
      expect(sdkMfaReplay.status).toBe(401);

      // 3. Production incomplete-secrets guard returns 503 SECURITY_CONFIGURATION_INCOMPLETE
      const incompleteProdEnv: WorkerEnv = {
        ...env,
        ENVIRONMENT: 'production',
        SESSION_SECRET: 'replace-with-secret',
      };
      const prodGuardRes = await workerEntry.fetch(
        new Request('https://testnet.pi-trade-connect.site/api/v1/auth/pi-sdk-login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ accessToken: 'pi_sandbox_token_worker_sdk_01' }),
        }),
        incompleteProdEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
      );
      expect(prodGuardRes.status).toBe(503);
      expect(((await prodGuardRes.json()) as { error: string }).error).toBe('SECURITY_CONFIGURATION_INCOMPLETE');

      // 3b. WebAuthn /login/options production guard & /api/v1/config/public piOauthReady + CSP check
      const prodWebAuthnOptGuard = await workerEntry.fetch(
        new Request('https://testnet.pi-trade-connect.site/api/v1/auth/webauthn/login/options', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        }),
        incompleteProdEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
      );
      expect(prodWebAuthnOptGuard.status).toBe(503);
      expect(((await prodWebAuthnOptGuard.json()) as { error: string }).error).toBe('SECURITY_CONFIGURATION_INCOMPLETE');

      const prodWithoutClientIdEnv: WorkerEnv = {
        ...env,
        ENVIRONMENT: 'production',
        PI_OAUTH_CLIENT_ID: '',
      };
      const prodPubRes = await workerEntry.fetch(
        new Request('https://testnet.pi-trade-connect.site/api/v1/config/public'),
        prodWithoutClientIdEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
      );
      expect(prodPubRes.status).toBe(200);
      const prodPubJson = (await prodPubRes.json()) as { piOauthReady: boolean; piOauthConfigured: boolean };
      expect(prodPubJson.piOauthConfigured).toBe(false);
      expect(prodPubJson.piOauthReady).toBe(false);
      const cspHeader = prodPubRes.headers.get('content-security-policy') || '';
      expect(cspHeader).toContain('https://accounts.pinet.com');
      expect(cspHeader).toContain('https://sandbox.minepi.com');

      // 4. Express parity for /pi-sdk-login
      const expressSdk = await fetch(`${baseUrl}/api/v1/auth/pi-sdk-login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accessToken: 'pi_sandbox_token_express_sdk_01' }),
      });
      expect(expressSdk.status).toBe(200);
      expect(((await expressSdk.json()) as { authMethod: string }).authMethod).toBe('pi_sdk');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
      sqlite.close();
    }
  });

  it('propagates SESSION_IDLE_EXPIRED, survives non-fatal heartbeat failures, returns 503 on D1 lookup outage, and invalidates on current session revocation', async () => {
    const { sqlite, d1 } = createWorkerD1();
    const env = makeEnv(d1);
    const db = openConfiguredDatabase(':memory:');
    const { app } = createApiApp({ db });
    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const execCtx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
    const callWorker = async (p: string, init: RequestInit = {}, overrideEnv: WorkerEnv = env) =>
      workerEntry.fetch(new Request(`https://pi-app.farhanfaiz-author.workers.dev${p}`, init), overrideEnv, execCtx);

    try {
      // 1. Register merchant on Worker & Express
      const regWorker = await callWorker('/api/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'session-reg-worker@example.com',
          password: 'StrongPassword123!',
          fullName: 'Session Regression Merchant',
          accountType: 'MERCHANT',
          businessName: 'Session Regression Co',
        }),
      });
      expect(regWorker.status).toBe(201);
      const workerCookie = regWorker.headers.get('set-cookie')!.split(';')[0];
      const regWorkerJson = (await regWorker.json()) as { csrfToken: string };

      const regExpress = await fetch(`${baseUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'session-reg-express@example.com',
          password: 'StrongPassword123!',
          fullName: 'Session Express Merchant',
          accountType: 'MERCHANT',
          businessName: 'Session Express Co',
        }),
      });
      expect(regExpress.status).toBe(201);
      const expressCookie = regExpress.headers.get('set-cookie')!.split(';')[0];

      // 2. Non-fatal heartbeat write failure must NOT kill an active session
      sqlite.prepare("UPDATE sessions SET last_activity_at = datetime('now', '-5 minutes')").run();
      const heartbeatFailD1: D1Database = {
        prepare(sql: string) {
          const stmt = d1.prepare(sql);
          if (sql.includes('UPDATE sessions SET last_activity_at')) {
            return {
              ...stmt,
              bind(...vals: unknown[]) {
                const bound = stmt.bind(...vals);
                return {
                  ...bound,
                  async run() {
                    throw new Error('Transient D1 heartbeat write contention');
                  },
                };
              },
            } as unknown as D1PreparedStatement;
          }
          return stmt;
        },
        batch: d1.batch.bind(d1),
        exec: d1.exec.bind(d1),
        withSession: d1.withSession.bind(d1),
        dump: d1.dump.bind(d1),
      };
      const heartbeatSurvive = await callWorker(
        '/api/v1/auth/me',
        { headers: { Cookie: workerCookie } },
        { ...env, DB: heartbeatFailD1 }
      );
      expect(heartbeatSurvive.status).toBe(200);
      expect(((await heartbeatSurvive.json()) as { authenticated: boolean }).authenticated).toBe(true);

      // 3. Outer D1 lookup failure returns 503 AUTH_SERVICE_UNAVAILABLE instead of false 401 UNAUTHORIZED
      const lookupFailD1: D1Database = {
        prepare(sql: string) {
          if (sql.includes('FROM sessions s')) {
            throw new Error('D1 read replica unavailable');
          }
          return d1.prepare(sql);
        },
        batch: d1.batch.bind(d1),
        exec: d1.exec.bind(d1),
        withSession: d1.withSession.bind(d1),
        dump: d1.dump.bind(d1),
      };
      const protectedOutage = await callWorker(
        '/api/v1/merchants/dashboard',
        { headers: { Cookie: workerCookie } },
        { ...env, DB: lookupFailD1 }
      );
      expect(protectedOutage.status).toBe(503);
      expect(((await protectedOutage.json()) as { error: string }).error).toBe('AUTH_SERVICE_UNAVAILABLE');

      const meOutage = await callWorker(
        '/api/v1/auth/me',
        { headers: { Cookie: workerCookie } },
        { ...env, DB: lookupFailD1 }
      );
      expect(meOutage.status).toBe(503);
      expect(((await meOutage.json()) as { error: string }).error).toBe('AUTH_SERVICE_UNAVAILABLE');

      // 4. Current-session revocation invalidates session cleanly & marks revokedCurrent: true
      const sessionsRes = await callWorker('/api/v1/auth/sessions', {
        headers: { Cookie: workerCookie },
      });
      expect(sessionsRes.status).toBe(200);
      const { sessions } = (await sessionsRes.json()) as { sessions: Array<{ id: string; isCurrent: boolean }> };
      const currentSess = sessions.find((s) => s.isCurrent)!;
      expect(currentSess).toBeTruthy();

      const revokeRes = await callWorker(`/api/v1/auth/sessions/${encodeURIComponent(currentSess.id)}`, {
        method: 'DELETE',
        headers: { Cookie: workerCookie, 'X-CSRF-Token': regWorkerJson.csrfToken },
      });
      expect(revokeRes.status).toBe(200);
      expect(((await revokeRes.json()) as { revokedCurrent: boolean }).revokedCurrent).toBe(true);

      const postRevokeDash = await callWorker('/api/v1/merchants/dashboard', {
        headers: { Cookie: workerCookie },
      });
      expect(postRevokeDash.status).toBe(401);
      expect(((await postRevokeDash.json()) as { error: string }).error).toBe('UNAUTHORIZED');

      // 5. Idle-expired session returns SESSION_IDLE_EXPIRED cleanly on Worker & Express
      const login2 = await callWorker('/api/v1/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'session-reg-worker@example.com', password: 'StrongPassword123!' }),
      });
      expect(login2.status).toBe(200);
      const cookie2 = login2.headers.get('set-cookie')!.split(';')[0];

      sqlite.prepare("UPDATE sessions SET last_activity_at = datetime('now', '-2 hours')").run();
      const idleProtected = await callWorker('/api/v1/merchants/dashboard', {
        headers: { Cookie: cookie2 },
      });
      expect(idleProtected.status).toBe(401);
      expect(((await idleProtected.json()) as { error: string }).error).toBe('SESSION_IDLE_EXPIRED');

      // Also verify /api/v1/auth/me exposes sessionExpiredReason on idle expiry
      const login3 = await callWorker('/api/v1/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'session-reg-worker@example.com', password: 'StrongPassword123!' }),
      });
      const cookie3 = login3.headers.get('set-cookie')!.split(';')[0];
      sqlite.prepare("UPDATE sessions SET last_activity_at = datetime('now', '-2 hours')").run();
      const idleMe = await callWorker('/api/v1/auth/me', { headers: { Cookie: cookie3 } });
      expect(idleMe.status).toBe(200);
      const idleMeJson = (await idleMe.json()) as { authenticated: boolean; sessionExpiredReason?: string };
      expect(idleMeJson.authenticated).toBe(false);
      expect(idleMeJson.sessionExpiredReason).toBe('SESSION_IDLE_EXPIRED');

      // Express parity: concurrent requests must revoke and audit one expired session only.
      // The request that observes the row reports SESSION_IDLE_EXPIRED; a racing request
      // that arrives after deletion correctly receives the generic UNAUTHORIZED response.
      db.prepare("UPDATE sessions SET last_activity_at = datetime('now', '-2 hours')").run();
      const expressIdleResponses = await Promise.all([
        fetch(`${baseUrl}/api/v1/merchants/dashboard`, { headers: { Cookie: expressCookie } }),
        fetch(`${baseUrl}/api/v1/merchants/dashboard`, { headers: { Cookie: expressCookie } }),
      ]);
      const expressIdleErrors = await Promise.all(
        expressIdleResponses.map(async (response) => {
          expect(response.status).toBe(401);
          return ((await response.json()) as { error: string }).error;
        })
      );
      expect(expressIdleErrors).toContain('SESSION_IDLE_EXPIRED');
      expect(expressIdleErrors.every((error) => ['SESSION_IDLE_EXPIRED', 'UNAUTHORIZED'].includes(error))).toBe(true);
      const expressUser = db.prepare('SELECT id FROM users WHERE email = ?').get('session-reg-express@example.com') as { id: string };
      const expressExpiryAuditCount = db
        .prepare("SELECT COUNT(*) AS count FROM audit_logs WHERE actor_user_id = ? AND action = 'SESSION_IDLE_EXPIRED'")
        .get(expressUser.id) as { count: number };
      expect(expressExpiryAuditCount.count).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
      sqlite.close();
    }
  });
});
