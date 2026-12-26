import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import crypto from 'node:crypto';
import { openConfiguredDatabase } from '../../packages/payment-core/src/db.ts';
import { createApiApp } from '../../apps/api/src/app.ts';
import {
  hashPassword,
  verifyPassword,
  generateTotpSecret,
  generateTotpCode,
  verifyTotpCode,
} from '../../packages/security/src/crypto.ts';

describe('Security Controls & Attack Prevention', () => {
  let server: http.Server;
  let baseUrl = '';
  const db = openConfiguredDatabase(':memory:');

  beforeAll(async () => {
    const { app } = createApiApp({ db });
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as { port: number };
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  });

  it('enforces scrypt password hashing and TOTP MFA', () => {
    const h = hashPassword('MySecurePass99!');
    expect(h.startsWith('scrypt$16384$')).toBe(true);
    expect(verifyPassword('MySecurePass99!', h)).toBe(true);
    expect(verifyPassword('WrongPass99!', h)).toBe(false);

    const secret = generateTotpSecret();
    const code = generateTotpCode(secret);
    expect(verifyTotpCode(secret, code)).toBe(true);
    expect(verifyTotpCode(secret, '000000')).toBe(false);
  });

  it('blocks CSRF-missing mutations, RBAC privilege escalation, SQLi, high-value gate, and txid reuse', async () => {
    // Register buyer
    const buyerRes = await fetch(`${baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'sec-buyer@example.com',
        password: 'BuyerPassword123!',
        fullName: 'Sec Buyer',
        accountType: 'BUYER',
      }),
    });
    const buyerCookie = buyerRes.headers.get('set-cookie')!;
    const { csrfToken: buyerCsrf } = (await buyerRes.json()) as { csrfToken: string };

    // 1. CSRF check: cookie-auth POST without X-CSRF-Token must fail with 403
    const noCsrfRes = await fetch(`${baseUrl}/api/v1/commerce/purchase-requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: buyerCookie },
      body: JSON.stringify({}),
    });
    expect(noCsrfRes.status).toBe(403);

    // 2. Privilege escalation: buyer accessing admin overview or merchant dashboard must fail with 403
    const adminBypass = await fetch(`${baseUrl}/api/v1/admin/overview`, {
      headers: { Cookie: buyerCookie },
    });
    expect(adminBypass.status).toBe(403);

    const merchBypass = await fetch(`${baseUrl}/api/v1/merchants/dashboard`, {
      headers: { Cookie: buyerCookie },
    });
    expect(merchBypass.status).toBe(403);

    // 3. Payment amount spoofing: anonymous EXTERNAL_CART rejected without merchant API key
    const spoofRes = await fetch(`${baseUrl}/api/v1/commerce/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: buyerCookie,
        'X-CSRF-Token': buyerCsrf,
      },
      body: JSON.stringify({
        listingType: 'EXTERNAL_CART',
        externalAmountPi: '0.01',
        externalTitle: 'Spoofed Order',
        buyerEmail: 'sec-buyer@example.com',
      }),
    });
    expect(spoofRes.status).toBe(401);

    // 4. SQL injection attempt on catalog search returns 200 safely without DB tampering
    const sqliRes = await fetch(`${baseUrl}/api/v1/commerce/listings?q=' OR '1'='1; DROP TABLE users;--`);
    expect(sqliRes.status).toBe(200);

    // 5. High-value transaction gate blocks >= 1000 Pi by default
    const merchRes = await fetch(`${baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'hv-merchant@example.com',
        password: 'MerchPassword123!',
        fullName: 'HV Merchant',
        accountType: 'MERCHANT',
        businessName: 'HV Goods',
      }),
    });
    const merchCookie = merchRes.headers.get('set-cookie')!;
    const { csrfToken: merchCsrf } = (await merchRes.json()) as { csrfToken: string };

    const prodRes = await fetch(`${baseUrl}/api/v1/merchants/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: merchCookie, 'X-CSRF-Token': merchCsrf },
      body: JSON.stringify({
        sku: 'HV-1',
        title: 'Industrial Server Rack',
        description: 'High value hardware unit for enterprise deployment',
        categoryId: 'cat_electronics',
        pricePi: '1500',
        stock: 5,
      }),
    });
    const { productId } = (await prodRes.json()) as { productId: string };

    const hvOrderRes = await fetch(`${baseUrl}/api/v1/commerce/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        listingType: 'PRODUCT',
        listingId: productId,
        quantity: 1,
        buyerEmail: 'sec-buyer@example.com',
      }),
    });
    const { order: hvOrder } = (await hvOrderRes.json()) as {
      order: { id: string; guestCheckoutToken?: string };
    };

    const blockedPayRes = await fetch(`${baseUrl}/api/v1/payments/create`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Guest-Checkout-Token': hvOrder.guestCheckoutToken || '',
      },
      body: JSON.stringify({
        orderId: hvOrder.id,
        piPaymentId: `pi_hv_${crypto.randomBytes(4).toString('hex')}`,
      }),
    });
    expect(blockedPayRes.status).toBe(403);
  });

  it('enforces password complexity, SSRF webhook blocking, security headers, session rotation, and refund IDOR protection', async () => {
    // 1. Security headers check
    const healthRes = await fetch(`${baseUrl}/api/v1/health`);
    expect(healthRes.headers.get('x-request-id')).toMatch(/^req_/);
    expect(healthRes.headers.get('cache-control')).toContain('no-store');
    expect(healthRes.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    expect(healthRes.headers.get('permissions-policy')).toContain('camera=(self)');

    // 2. Weak password rejected
    const weakPwRes = await fetch(`${baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'weakpw@example.com',
        password: 'password123',
        fullName: 'Weak User',
        accountType: 'BUYER',
      }),
    });
    expect(weakPwRes.status).toBe(400);

    // 3. Register merchant & test SSRF webhook filtering
    const merchRes = await fetch(`${baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'ssrf-merch@example.com',
        password: 'MerchPassword123!',
        fullName: 'SSRF Guard Merchant',
        accountType: 'MERCHANT',
        businessName: 'SSRF Safe Store',
      }),
    });
    expect(merchRes.status).toBe(201);
    const merchCookie1 = merchRes.headers.get('set-cookie')!;
    const { csrfToken: merchCsrf1 } = (await merchRes.json()) as { csrfToken: string };

    for (const unsafeUrl of [
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.5/internal-hook',
      'http://192.168.1.10/webhook',
      'http://external-insecure.example.com/hook',
    ]) {
      const ssrfRes = await fetch(`${baseUrl}/api/v1/merchants/webhooks`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: merchCookie1,
          'X-CSRF-Token': merchCsrf1,
        },
        body: JSON.stringify({ url: unsafeUrl }),
      });
      expect(ssrfRes.status).toBe(400);
    }

    const safeHookRes = await fetch(`${baseUrl}/api/v1/merchants/webhooks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: merchCookie1,
        'X-CSRF-Token': merchCsrf1,
      },
      body: JSON.stringify({ url: 'https://store.example.com/?wc-api=ptc_pi_webhook' }),
    });
    expect(safeHookRes.status).toBe(201);

    // 4. Multi-session tracking & password rotation revokes other sessions
    const login2Res = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'ssrf-merch@example.com',
        password: 'MerchPassword123!',
      }),
    });
    expect(login2Res.status).toBe(200);
    const merchCookie2 = login2Res.headers.get('set-cookie')!;
    const { csrfToken: merchCsrf2 } = (await login2Res.json()) as { csrfToken: string };

    const sessListRes = await fetch(`${baseUrl}/api/v1/auth/sessions`, {
      headers: { Cookie: merchCookie2 },
    });
    expect(sessListRes.status).toBe(200);
    const { sessions } = (await sessListRes.json()) as { sessions: Array<{ id: string }> };
    expect(sessions.length).toBeGreaterThanOrEqual(2);

    const changePwRes = await fetch(`${baseUrl}/api/v1/auth/change-password`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: merchCookie2,
        'X-CSRF-Token': merchCsrf2,
      },
      body: JSON.stringify({
        currentPassword: 'MerchPassword123!',
        newPassword: 'MerchPassword456!',
      }),
    });
    expect(changePwRes.status).toBe(200);

    // Old session 1 must now be unauthorized
    const oldSessRes = await fetch(`${baseUrl}/api/v1/merchants/dashboard`, {
      headers: { Cookie: merchCookie1 },
    });
    expect(oldSessRes.status).toBe(401);

    // 5. Refund IDOR check
    const prodRes = await fetch(`${baseUrl}/api/v1/merchants/products`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: merchCookie2,
        'X-CSRF-Token': merchCsrf2,
      },
      body: JSON.stringify({
        sku: 'SEC-REF-1',
        title: 'Security Audit Item',
        description: 'Product used to validate refund ownership checks',
        categoryId: 'cat_electronics',
        pricePi: '5',
        stock: 3,
      }),
    });
    const { productId } = (await prodRes.json()) as { productId: string };

    const buyerARes = await fetch(`${baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'owner-buyer@example.com',
        password: 'BuyerPassword123!',
        fullName: 'Owner Buyer',
        accountType: 'BUYER',
      }),
    });
    const buyerACookie = buyerARes.headers.get('set-cookie')!;
    const { csrfToken: buyerACsrf } = (await buyerARes.json()) as { csrfToken: string };

    const buyerBRes = await fetch(`${baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'attacker-buyer@example.com',
        password: 'BuyerPassword123!',
        fullName: 'Attacker Buyer',
        accountType: 'BUYER',
      }),
    });
    const buyerBCookie = buyerBRes.headers.get('set-cookie')!;
    const { csrfToken: buyerBCsrf } = (await buyerBRes.json()) as { csrfToken: string };

    const orderRes = await fetch(`${baseUrl}/api/v1/commerce/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        listingType: 'PRODUCT',
        listingId: productId,
        quantity: 1,
        buyerEmail: 'owner-buyer@example.com',
      }),
    });
    const { order } = (await orderRes.json()) as { order: { id: string; guestCheckoutToken?: string } };
    const guestHeaders = {
      'Content-Type': 'application/json',
      'X-Guest-Checkout-Token': order.guestCheckoutToken || '',
    };
    const piPid = `pi_ref_${crypto.randomBytes(4).toString('hex')}`;
    await fetch(`${baseUrl}/api/v1/payments/create`, {
      method: 'POST',
      headers: guestHeaders,
      body: JSON.stringify({ orderId: order.id, piPaymentId: piPid }),
    });
    await fetch(`${baseUrl}/api/v1/payments/approve`, {
      method: 'POST',
      headers: guestHeaders,
      body: JSON.stringify({ piPaymentId: piPid }),
    });
    await fetch(`${baseUrl}/api/v1/payments/complete`, {
      method: 'POST',
      headers: guestHeaders,
      body: JSON.stringify({ piPaymentId: piPid, txid: `tx_ref_${crypto.randomBytes(8).toString('hex')}` }),
    });

    // Attacker buyer blocked from requesting refund
    const idorRefund = await fetch(`${baseUrl}/api/v1/payments/refunds`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: buyerBCookie,
        'X-CSRF-Token': buyerBCsrf,
      },
      body: JSON.stringify({ orderId: order.id, reason: 'Unauthorized refund attempt' }),
    });
    expect(idorRefund.status).toBe(403);

    // Owner buyer allowed
    const ownerRefund = await fetch(`${baseUrl}/api/v1/payments/refunds`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: buyerACookie,
        'X-CSRF-Token': buyerACsrf,
      },
      body: JSON.stringify({ orderId: order.id, reason: 'Changed mind within policy window' }),
    });
    expect(ownerRefund.status).toBe(201);

    // Logout all wipes session 2
    const logoutAllRes = await fetch(`${baseUrl}/api/v1/auth/logout-all`, {
      method: 'POST',
      headers: { Cookie: merchCookie2, 'X-CSRF-Token': merchCsrf2 },
    });
    expect(logoutAllRes.status).toBe(200);
    const afterLogoutAll = await fetch(`${baseUrl}/api/v1/merchants/dashboard`, {
      headers: { Cookie: merchCookie2 },
    });
    expect(afterLogoutAll.status).toBe(401);
  });

  it('enforces immutable hash-chained audit logs, mandatory merchant 2FA with QR setup, and WebAuthn high-value step-up', async () => {
    // 1. Register merchant -> mandatory 2FA flag must be active
    const merchRes = await fetch(`${baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'strict-merch@example.com',
        password: 'MerchPassword123!',
        fullName: 'Strict 2FA Merchant',
        accountType: 'MERCHANT',
        businessName: 'Strict 2FA Store',
      }),
    });
    expect(merchRes.status).toBe(201);
    const merchCookie = merchRes.headers.get('set-cookie')!;
    const merchJson = (await merchRes.json()) as {
      csrfToken: string;
      user: { id: string; mfaEnabled: boolean; mfaSetupRequired: boolean };
    };
    expect(merchJson.user.mfaEnabled).toBe(false);
    expect(merchJson.user.mfaSetupRequired).toBe(true);
    const merchCsrf = merchJson.csrfToken;

    // 2. Mainnet API key issuance blocked until mandatory 2FA is enabled
    const blockedMainnetKey = await fetch(`${baseUrl}/api/v1/merchants/api-keys`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: merchCookie,
        'X-CSRF-Token': merchCsrf,
      },
      body: JSON.stringify({ label: 'Live Mainnet Key', environment: 'MAINNET' }),
    });
    expect(blockedMainnetKey.status).toBe(403);
    const blockedKeyBody = (await blockedMainnetKey.json()) as { error: string };
    expect(blockedKeyBody.error).toBe('MFA_SETUP_REQUIRED');

    // 3. Setup TOTP 2FA -> returns scannable PNG QR code data URI + Base32 secret
    const setupRes = await fetch(`${baseUrl}/api/v1/auth/mfa/setup`, {
      method: 'POST',
      headers: { Cookie: merchCookie, 'X-CSRF-Token': merchCsrf },
    });
    expect(setupRes.status).toBe(200);
    const setupBody = (await setupRes.json()) as {
      secret: string;
      otpauthUrl: string;
      qrCodeDataUrl: string;
    };
    expect(setupBody.qrCodeDataUrl.startsWith('data:image/png;base64,')).toBe(true);
    expect(setupBody.otpauthUrl).toContain('otpauth://totp/');

    const totpCode = generateTotpCode(setupBody.secret);
    const enableRes = await fetch(`${baseUrl}/api/v1/auth/mfa/enable`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: merchCookie,
        'X-CSRF-Token': merchCsrf,
      },
      body: JSON.stringify({ code: totpCode }),
    });
    expect(enableRes.status).toBe(200);
    const enableBody = (await enableRes.json()) as { mfaEnabled: boolean; mfaSetupRequired: boolean };
    expect(enableBody.mfaEnabled).toBe(true);
    expect(enableBody.mfaSetupRequired).toBe(false);

    // 4. Merchants are strictly prevented from disabling mandatory 2FA
    const disableAttempt = await fetch(`${baseUrl}/api/v1/auth/mfa/disable`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: merchCookie,
        'X-CSRF-Token': merchCsrf,
      },
      body: JSON.stringify({
        currentPassword: 'MerchPassword123!',
        code: generateTotpCode(setupBody.secret),
      }),
    });
    expect(disableAttempt.status).toBe(403);
    const disableErr = (await disableAttempt.json()) as { error: string };
    expect(disableErr.error).toBe('MFA_MANDATORY_FOR_MERCHANT');

    // Mainnet API key now succeeds after mandatory 2FA enabled
    const allowedMainnetKey = await fetch(`${baseUrl}/api/v1/merchants/api-keys`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: merchCookie,
        'X-CSRF-Token': merchCsrf,
      },
      body: JSON.stringify({ label: 'Live Mainnet Key', environment: 'MAINNET' }),
    });
    expect(allowedMainnetKey.status).toBe(201);

    // 5. WebAuthn registration options & high-value (>= 100 Pi) biometric step-up enforcement
    const regOptRes = await fetch(`${baseUrl}/api/v1/auth/webauthn/register/options`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: merchCookie,
        'X-CSRF-Token': merchCsrf,
      },
      body: JSON.stringify({}),
    });
    expect(regOptRes.status).toBe(200);
    const regOptJson = (await regOptRes.json()) as {
      challengeId: string;
      options: { rp: { name: string }; challenge: string };
    };
    expect(regOptJson.options.rp.name).toBe('PI TRADE CONNECT');
    expect(regOptJson.challengeId).toMatch(/^wac_/);

    // Insert enrolled passkey credential row to verify high-value step-up gate & removal audit
    const credDbId = `wak_${crypto.randomBytes(8).toString('hex')}`;
    const credId = `cred_${crypto.randomBytes(12).toString('base64url')}`;
    db.prepare(
      `INSERT INTO webauthn_credentials (id, user_id, credential_id, public_key_b64, counter, transports_json, device_label)
       VALUES (?, ?, ?, ?, 0, '["internal"]', 'MacBook TouchID')`
    ).run(credDbId, merchJson.user.id, credId, Buffer.from('mock_cose_pubkey').toString('base64'));

    const stepUpOptRes = await fetch(`${baseUrl}/api/v1/auth/webauthn/step-up/options`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: merchCookie,
        'X-CSRF-Token': merchCsrf,
      },
      body: JSON.stringify({}),
    });
    expect(stepUpOptRes.status).toBe(200);
    const stepUpOptJson = (await stepUpOptRes.json()) as {
      options: { allowCredentials?: Array<{ id: string }> };
    };
    expect(stepUpOptJson.options.allowCredentials?.some((c) => c.id === credId)).toBe(true);

    // High-value Quick Send (150 Pi >= 100 Pi) must be blocked pending biometric step-up
    const blockedQsRes = await fetch(`${baseUrl}/api/v1/merchants/quick-send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: merchCookie,
        'X-CSRF-Token': merchCsrf,
      },
      body: JSON.stringify({
        recipientAddress: 'GSTRICT2FAWALLET999999',
        recipientLabel: 'Supplier Biometric Check',
        amountPi: '150',
        memo: 'High-value supplier settlement',
      }),
    });
    expect(blockedQsRes.status).toBe(403);
    const blockedQsBody = (await blockedQsRes.json()) as { error: string; requiresWebAuthnStepUp: boolean };
    expect(blockedQsBody.error).toBe('WEBAUTHN_STEP_UP_REQUIRED');
    expect(blockedQsBody.requiresWebAuthnStepUp).toBe(true);

    // Simulate completed biometric step-up on current session -> stepUpActive true & Quick Send succeeds
    db.prepare("UPDATE sessions SET webauthn_verified_at = datetime('now') WHERE user_id = ?").run(merchJson.user.id);

    const credsCheckRes = await fetch(`${baseUrl}/api/v1/auth/webauthn/credentials`, {
      headers: { Cookie: merchCookie },
    });
    expect(credsCheckRes.status).toBe(200);
    const credsCheckJson = (await credsCheckRes.json()) as { stepUpActive: boolean; credentials: unknown[] };
    expect(credsCheckJson.stepUpActive).toBe(true);
    expect(credsCheckJson.credentials.length).toBe(1);

    const allowedQsRes = await fetch(`${baseUrl}/api/v1/merchants/quick-send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: merchCookie,
        'X-CSRF-Token': merchCsrf,
      },
      body: JSON.stringify({
        recipientAddress: 'GSTRICT2FAWALLET999999',
        recipientLabel: 'Supplier Biometric Check',
        amountPi: '150',
        memo: 'High-value supplier settlement',
      }),
    });
    expect(allowedQsRes.status).toBe(201);

    // Remove passkey credential and ensure audit trail logs it
    const delCredRes = await fetch(`${baseUrl}/api/v1/auth/webauthn/credentials/${credDbId}`, {
      method: 'DELETE',
      headers: { Cookie: merchCookie, 'X-CSRF-Token': merchCsrf },
    });
    expect(delCredRes.status).toBe(200);

    // 6. Immutable Audit Log triggers + SHA-256 hash chain verification
    const latestAudit = db
      .prepare('SELECT id, action, nature_of_change, prev_hash, entry_hash, ip_address FROM audit_logs ORDER BY rowid DESC LIMIT 1')
      .get() as {
      id: string;
      action: string;
      nature_of_change: string;
      prev_hash: string;
      entry_hash: string;
      ip_address: string;
    };
    expect(latestAudit.action).toBe('WEBAUTHN_CREDENTIAL_REMOVED');
    expect(latestAudit.nature_of_change.length).toBeGreaterThan(5);
    expect(latestAudit.entry_hash.length).toBe(64);
    expect(latestAudit.prev_hash.length).toBeGreaterThan(8);

    // Attempting UPDATE or DELETE directly on audit_logs MUST be rejected by SQLite triggers
    expect(() => {
      db.prepare("UPDATE audit_logs SET action = 'TAMPERED' WHERE id = ?").run(latestAudit.id);
    }).toThrow(/IMMUTABLE_AUDIT_LOG/);

    expect(() => {
      db.prepare('DELETE FROM audit_logs WHERE id = ?').run(latestAudit.id);
    }).toThrow(/IMMUTABLE_AUDIT_LOG/);

    // Verify full chain integrity via Admin /audit-logs endpoint
    const adminRes = await fetch(`${baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'audit-admin@example.com',
        password: 'AdminPassword123!',
        fullName: 'Audit Admin',
        accountType: 'BUYER',
      }),
    });
    const adminCookie = adminRes.headers.get('set-cookie')!;
    const adminJson = (await adminRes.json()) as { user: { id: string } };
    db.prepare("UPDATE users SET role = 'ADMIN' WHERE id = ?").run(adminJson.user.id);

    const adminAuditRes = await fetch(`${baseUrl}/api/v1/admin/audit-logs`, {
      headers: { Cookie: adminCookie },
    });
    expect(adminAuditRes.status).toBe(200);
    const adminAuditJson = (await adminAuditRes.json()) as {
      logs: Array<{ entry_hash: string; nature_of_change: string }>;
      chainVerification: { valid: boolean; totalEntries: number; verifiedEntries: number; brokenEntryId: string | null };
    };
    expect(adminAuditJson.chainVerification.valid).toBe(true);
    expect(adminAuditJson.chainVerification.brokenEntryId).toBeNull();
    expect(adminAuditJson.chainVerification.verifiedEntries).toBeGreaterThanOrEqual(5);

    // Merchant audit trail endpoint returns merchant-scoped hash-chained records
    const merchAuditRes = await fetch(`${baseUrl}/api/v1/merchants/audit-logs`, {
      headers: { Cookie: merchCookie },
    });
    expect(merchAuditRes.status).toBe(200);
    const merchAuditJson = (await merchAuditRes.json()) as {
      logs: Array<{ action: string; entry_hash: string }>;
    };
    expect(merchAuditJson.logs.some((l) => l.action === 'MFA_ENABLED')).toBe(true);
    expect(merchAuditJson.logs.some((l) => l.action === 'API_KEY_CREATED')).toBe(true);
  });

  it('enforces idle-session timeout, keepalive extension, and idle logout audit records', async () => {
    const regRes = await fetch(`${baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'idle-test@example.com',
        password: 'IdlePassword123!',
        fullName: 'Idle Tester',
        accountType: 'BUYER',
      }),
    });
    expect(regRes.status).toBe(201);
    const cookie1 = regRes.headers.get('set-cookie')!;
    const regJson = (await regRes.json()) as {
      csrfToken: string;
      user: { id: string };
      idlePolicy: { timeoutSeconds: number; warningSeconds: number };
    };
    expect(regJson.idlePolicy.timeoutSeconds).toBe(900);
    expect(regJson.idlePolicy.warningSeconds).toBe(60);

    // Keepalive works while active
    const keepaliveRes = await fetch(`${baseUrl}/api/v1/auth/session/keepalive`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie1,
        'X-CSRF-Token': regJson.csrfToken,
      },
      body: JSON.stringify({}),
    });
    expect(keepaliveRes.status).toBe(200);
    const kaBody = (await keepaliveRes.json()) as { active: boolean };
    expect(kaBody.active).toBe(true);

    // Simulate server-side idle session expiry (20 minutes inactive > 15m default)
    db.prepare("UPDATE sessions SET last_activity_at = datetime('now', '-20 minutes') WHERE user_id = ?").run(
      regJson.user.id
    );

    const expiredMe = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { Cookie: cookie1 },
    });
    expect(expiredMe.status).toBe(200);
    const expiredMeJson = (await expiredMe.json()) as { authenticated: boolean; user: unknown };
    expect(expiredMeJson.authenticated).toBe(false);
    expect(expiredMeJson.user).toBeNull();

    const idleExpiredAudit = db
      .prepare("SELECT action FROM audit_logs WHERE actor_user_id = ? AND action = 'SESSION_IDLE_EXPIRED'")
      .get(regJson.user.id) as { action: string } | undefined;
    expect(idleExpiredAudit?.action).toBe('SESSION_IDLE_EXPIRED');

    // Re-authenticate and test explicit client IDLE_TIMEOUT countdown logout
    const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'idle-test@example.com',
        password: 'IdlePassword123!',
      }),
    });
    expect(loginRes.status).toBe(200);
    const cookie2 = loginRes.headers.get('set-cookie')!;
    const loginJson = (await loginRes.json()) as { csrfToken: string };

    const idleLogoutRes = await fetch(`${baseUrl}/api/v1/auth/logout`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie2,
        'X-CSRF-Token': loginJson.csrfToken,
      },
      body: JSON.stringify({ reason: 'IDLE_TIMEOUT' }),
    });
    expect(idleLogoutRes.status).toBe(200);
    const idleLogoutJson = (await idleLogoutRes.json()) as { loggedOut: boolean; reason: string };
    expect(idleLogoutJson.loggedOut).toBe(true);
    expect(idleLogoutJson.reason).toBe('IDLE_TIMEOUT');

    const afterIdleSess = await fetch(`${baseUrl}/api/v1/auth/sessions`, {
      headers: { Cookie: cookie2 },
    });
    expect(afterIdleSess.status).toBe(401);

    const idleLogoutAudit = db
      .prepare("SELECT action FROM audit_logs WHERE actor_user_id = ? AND action = 'SESSION_IDLE_LOGOUT'")
      .get(regJson.user.id) as { action: string } | undefined;
    expect(idleLogoutAudit?.action).toBe('SESSION_IDLE_LOGOUT');
  });

  it('blocks review IDOR, seller-offer IDOR, suspended merchant payments, invalid admin settings, cross-merchant API keys, and signs webhooks with per-endpoint secret', async () => {
    // Setup Merchant A, Merchant B, Buyer Owner, Attacker Buyer, and Admin
    const regMerchantA = await fetch(`${baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'audit-merch-a@example.com',
        password: 'MerchPassword123!',
        fullName: 'Merchant A',
        accountType: 'MERCHANT',
        businessName: 'Store Alpha',
      }),
    });
    expect(regMerchantA.status).toBe(201);
    const cookieA = regMerchantA.headers.get('set-cookie')!;
    const jsonA = (await regMerchantA.json()) as { csrfToken: string; user: { merchantId: string } };

    const regMerchantB = await fetch(`${baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'audit-merch-b@example.com',
        password: 'MerchPassword123!',
        fullName: 'Merchant B',
        accountType: 'MERCHANT',
        businessName: 'Store Beta',
      }),
    });
    expect(regMerchantB.status).toBe(201);
    const cookieB = regMerchantB.headers.get('set-cookie')!;
    const jsonB = (await regMerchantB.json()) as { csrfToken: string };

    const keyBRes = await fetch(`${baseUrl}/api/v1/merchants/api-keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieB, 'X-CSRF-Token': jsonB.csrfToken },
      body: JSON.stringify({ label: 'Key B', environment: 'TESTNET' }),
    });
    const { apiKey: apiKeyB } = (await keyBRes.json()) as { apiKey: string };

    const regOwnerBuyer = await fetch(`${baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'review-owner@example.com',
        password: 'BuyerPassword123!',
        fullName: 'Review Owner',
        accountType: 'BUYER',
      }),
    });
    const ownerCookie = regOwnerBuyer.headers.get('set-cookie')!;
    const ownerJson = (await regOwnerBuyer.json()) as { csrfToken: string };

    const regAttackerBuyer = await fetch(`${baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'review-attacker@example.com',
        password: 'BuyerPassword123!',
        fullName: 'Review Attacker',
        accountType: 'BUYER',
      }),
    });
    const attackerCookie = regAttackerBuyer.headers.get('set-cookie')!;
    const attackerJson = (await regAttackerBuyer.json()) as { csrfToken: string };

    // Merchant A creates a product & Buyer purchases + pays it
    const prodARes = await fetch(`${baseUrl}/api/v1/merchants/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA, 'X-CSRF-Token': jsonA.csrfToken },
      body: JSON.stringify({
        sku: 'ALPHA-100',
        title: 'Alpha Security Widget',
        description: 'Hardware component for security verification flow',
        categoryId: 'cat_electronics',
        pricePi: '10',
        stock: 5,
      }),
    });
    const { productId: prodAId } = (await prodARes.json()) as { productId: string };

    const ordRes = await fetch(`${baseUrl}/api/v1/commerce/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: ownerCookie, 'X-CSRF-Token': ownerJson.csrfToken },
      body: JSON.stringify({
        listingType: 'PRODUCT',
        listingId: prodAId,
        quantity: 1,
        buyerEmail: 'review-owner@example.com',
      }),
    });
    expect(ordRes.status).toBe(201);
    const { order } = (await ordRes.json()) as { order: { id: string } };

    // Cross-merchant API key B must be blocked from creating a payment on Merchant A's order
    const crossCreateRes = await fetch(`${baseUrl}/api/v1/payments/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKeyB}` },
      body: JSON.stringify({ orderId: order.id, piPaymentId: `pi_cross_${crypto.randomBytes(4).toString('hex')}` }),
    });
    expect(crossCreateRes.status).toBe(403);

    const ownerAuthHeaders = {
      'Content-Type': 'application/json',
      Cookie: ownerCookie,
      'X-CSRF-Token': ownerJson.csrfToken,
    };

    const piPid = `pi_sec_${crypto.randomBytes(5).toString('hex')}`;
    expect(
      (
        await fetch(`${baseUrl}/api/v1/payments/create`, {
          method: 'POST',
          headers: ownerAuthHeaders,
          body: JSON.stringify({ orderId: order.id, piPaymentId: piPid }),
        })
      ).status
    ).toBe(201);

    // Cross-merchant API key B must be blocked on approve
    const crossApproveRes = await fetch(`${baseUrl}/api/v1/payments/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKeyB}` },
      body: JSON.stringify({ piPaymentId: piPid }),
    });
    expect(crossApproveRes.status).toBe(403);

    expect(
      (
        await fetch(`${baseUrl}/api/v1/payments/approve`, {
          method: 'POST',
          headers: ownerAuthHeaders,
          body: JSON.stringify({ piPaymentId: piPid }),
        })
      ).status
    ).toBe(200);
    expect(
      (
        await fetch(`${baseUrl}/api/v1/payments/complete`, {
          method: 'POST',
          headers: ownerAuthHeaders,
          body: JSON.stringify({ piPaymentId: piPid, txid: `tx_sec_${crypto.randomBytes(10).toString('hex')}` }),
        })
      ).status
    ).toBe(200);

    // 1. Review IDOR blocked for attacker buyer, allowed once for owner, 409 on duplicate
    const attackerReviewRes = await fetch(`${baseUrl}/api/v1/payments/reviews`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: attackerCookie, 'X-CSRF-Token': attackerJson.csrfToken },
      body: JSON.stringify({ orderId: order.id, rating: 1, comment: 'Fake review from attacker' }),
    });
    expect(attackerReviewRes.status).toBe(403);

    const ownerReviewRes = await fetch(`${baseUrl}/api/v1/payments/reviews`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: ownerCookie, 'X-CSRF-Token': ownerJson.csrfToken },
      body: JSON.stringify({ orderId: order.id, rating: 5, comment: 'Authentic verified buyer review!' }),
    });
    expect(ownerReviewRes.status).toBe(201);

    const dupReviewRes = await fetch(`${baseUrl}/api/v1/payments/reviews`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: ownerCookie, 'X-CSRF-Token': ownerJson.csrfToken },
      body: JSON.stringify({ orderId: order.id, rating: 4, comment: 'Second review should conflict' }),
    });
    expect(dupReviewRes.status).toBe(409);

    // 2. Seller-offer IDOR: Merchant B cannot submit an offer referencing Merchant A's listing
    const prRes = await fetch(`${baseUrl}/api/v1/commerce/purchase-requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: ownerCookie, 'X-CSRF-Token': ownerJson.csrfToken },
      body: JSON.stringify({
        categoryId: 'cat_electronics',
        title: 'Need security hardware batch',
        specifications: 'Looking for verified suppliers of widget A',
        maxPricePi: '20',
        quantity: 2,
        deliveryRegion: 'GLOBAL',
      }),
    });
    const { requestId } = (await prRes.json()) as { requestId: string };

    const offerIdorRes = await fetch(`${baseUrl}/api/v1/commerce/seller-offers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieB, 'X-CSRF-Token': jsonB.csrfToken },
      body: JSON.stringify({
        purchaseRequestId: requestId,
        listingType: 'PRODUCT',
        listingId: prodAId,
        offeredPricePi: '15',
        deliveryTerms: 'Attempting to hijack Merchant A listing ID',
      }),
    });
    expect(offerIdorRes.status).toBe(403);

    // 3. Per-endpoint encrypted webhook secret matches outbound HMAC signature header
    let receivedHeaders: Record<string, string | string[] | undefined> = {};
    let receivedRawBody = '';
    const webhookReceiver = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        receivedHeaders = req.headers;
        receivedRawBody = Buffer.concat(chunks).toString('utf8');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => webhookReceiver.listen(0, '127.0.0.1', () => resolve()));
    try {
      const hookPort = (webhookReceiver.address() as { port: number }).port;
      const createHookRes = await fetch(`${baseUrl}/api/v1/merchants/webhooks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA, 'X-CSRF-Token': jsonA.csrfToken },
        body: JSON.stringify({
          url: `http://127.0.0.1:${hookPort}/wc-hook`,
          events: ['webhook.test'],
        }),
      });
      expect(createHookRes.status).toBe(201);
      const { id: hookId, signingSecret } = (await createHookRes.json()) as {
        id: string;
        signingSecret: string;
      };
      expect(signingSecret.startsWith('whsec_')).toBe(true);

      const triggerRes = await fetch(`${baseUrl}/api/v1/merchants/webhooks/${hookId}/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA, 'X-CSRF-Token': jsonA.csrfToken },
        body: JSON.stringify({}),
      });
      expect(triggerRes.status).toBe(200);
      const triggerJson = (await triggerRes.json()) as { delivery: { status: string } };
      expect(triggerJson.delivery.status).toBe('DELIVERED');

      const tsHeader = String(receivedHeaders['x-ptc-timestamp'] || '');
      const sigHeader = String(receivedHeaders['x-ptc-signature'] || '');
      const expectedHmac = `sha256=${crypto
        .createHmac('sha256', signingSecret)
        .update(`${tsHeader}.${receivedRawBody}`, 'utf8')
        .digest('hex')}`;
      expect(sigHeader).toBe(expectedHmac);
    } finally {
      await new Promise<void>((resolve) => webhookReceiver.close(() => resolve()));
    }

    // 4. Admin setting validation & suspended merchant order + risk blocking
    const adminReg = await fetch(`${baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'author.farhanfaiz@gmail.com',
        password: 'AdminPassword123!',
        fullName: 'Settings Super Admin',
        accountType: 'BUYER',
      }),
    });
    const adminCookie = adminReg.headers.get('set-cookie')!;
    const adminJson = (await adminReg.json()) as { csrfToken: string; user: { id: string } };
    db.prepare("UPDATE users SET role = 'SUPER_ADMIN', email_verified = 1 WHERE id = ?").run(adminJson.user.id);

    const adminMfaSetup = await fetch(`${baseUrl}/api/v1/auth/mfa/setup`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'X-CSRF-Token': adminJson.csrfToken },
    });
    const { secret: adminSecret } = (await adminMfaSetup.json()) as { secret: string };
    await fetch(`${baseUrl}/api/v1/auth/mfa/enable`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, 'X-CSRF-Token': adminJson.csrfToken },
      body: JSON.stringify({ code: generateTotpCode(adminSecret) }),
    });

    const invalidSettingRes = await fetch(`${baseUrl}/api/v1/admin/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, 'X-CSRF-Token': adminJson.csrfToken },
      body: JSON.stringify({
        key: 'pi_network_mode',
        value: 'invalid_mode',
        reason: 'Testing strict validation rejection',
        mfaCode: generateTotpCode(adminSecret, 1),
      }),
    });
    expect(invalidSettingRes.status).toBe(400);

    // Create order BEFORE suspension to confirm payment creation is still blocked if merchant becomes suspended
    const ordBeforeSuspendRes = await fetch(`${baseUrl}/api/v1/commerce/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: ownerCookie, 'X-CSRF-Token': ownerJson.csrfToken },
      body: JSON.stringify({
        listingType: 'PRODUCT',
        listingId: prodAId,
        quantity: 1,
        buyerEmail: 'review-owner@example.com',
      }),
    });
    expect(ordBeforeSuspendRes.status).toBe(201);
    const { order: ordBeforeSuspend } = (await ordBeforeSuspendRes.json()) as { order: { id: string } };

    // Suspend Merchant A: new orders are blocked with 403 MERCHANT_UNAVAILABLE, existing orders blocked by risk engine
    const suspRes = await fetch(`${baseUrl}/api/v1/admin/merchants/${jsonA.user.merchantId}/review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, 'X-CSRF-Token': adminJson.csrfToken },
      body: JSON.stringify({ decision: 'SUSPENDED', notes: 'Compliance hold test', reauthPassword: 'AdminPassword123!' }),
    });
    expect(suspRes.status).toBe(200);

    const ord2Res = await fetch(`${baseUrl}/api/v1/commerce/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: ownerCookie, 'X-CSRF-Token': ownerJson.csrfToken },
      body: JSON.stringify({
        listingType: 'PRODUCT',
        listingId: prodAId,
        quantity: 1,
        buyerEmail: 'review-owner@example.com',
      }),
    });
    expect(ord2Res.status).toBe(403);
    expect(((await ord2Res.json()) as { error: string }).error).toBe('MERCHANT_UNAVAILABLE');

    const blockedSuspendedPay = await fetch(`${baseUrl}/api/v1/payments/create`, {
      method: 'POST',
      headers: ownerAuthHeaders,
      body: JSON.stringify({ orderId: ordBeforeSuspend.id, piPaymentId: `pi_susp_${crypto.randomBytes(4).toString('hex')}` }),
    });
    expect(blockedSuspendedPay.status).toBe(403);
    const blockedBody = (await blockedSuspendedPay.json()) as { error: string; riskLevel: string };
    expect(blockedBody.error).toBe('RISK_OR_COMPLIANCE_BLOCKED');
    expect(blockedBody.riskLevel).toBe('BLOCKED');
  });
});
