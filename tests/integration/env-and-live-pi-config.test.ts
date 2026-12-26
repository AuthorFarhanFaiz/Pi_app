import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import crypto from 'node:crypto';
import { openConfiguredDatabase } from '../../packages/payment-core/src/db.ts';
import { createApiApp } from '../../apps/api/src/app.ts';
import {
  buildConfigDiagnostics,
  buildPublicClientConfig,
  loadRuntimeConfig,
  resolveEffectivePiMode,
} from '../../apps/api/src/config/env.ts';
import { PiNetworkClient } from '../../packages/payment-core/src/pi-network-client.ts';
import {
  decryptSecret,
  encryptSecret,
  generateTotpCode,
  isPlaceholderSecretValue,
  reencryptSecret,
} from '../../packages/security/src/crypto.ts';

describe('Real Environment Configuration, Secret Decoupling & Strict Pi Mode Separation', () => {
  it('audits all 23 environment variables, rejects placeholders & secret reuse, and derives CORS/WebAuthn from APP_URL', () => {
    // 1. Placeholder strings from .env.example MUST be rejected as unconfigured
    expect(isPlaceholderSecretValue('replace-with-unique-64-hex-session-secret')).toBe(true);
    expect(isPlaceholderSecretValue('change-me-in-prod')).toBe(true);

    const placeholderEnv: Record<string, string> = {
      NODE_ENV: 'production',
      APP_URL: 'https://testnet.pi-trade-connect.site',
      SESSION_SECRET: 'replace-with-unique-64-hex-session-secret',
      COOKIE_SECRET: 'a'.repeat(64),
      WEBHOOK_SIGNING_SECRET: 'a'.repeat(64), // Reused secret with COOKIE_SECRET!
      CREDENTIAL_ENCRYPTION_KEY: '',
      PI_NETWORK_MODE: 'testnet_live',
      PI_API_KEY: '',
      PI_APP_ID: '',
    };

    const badCfg = loadRuntimeConfig(placeholderEnv);
    expect(badCfg.allowedOrigins).toContain('https://testnet.pi-trade-connect.site');
    expect(badCfg.webauthnOrigin).toBe('https://testnet.pi-trade-connect.site');
    expect(badCfg.webauthnRpId).toBe('testnet.pi-trade-connect.site');
    expect(badCfg.piApiKey).toBe('');

    const badDiag = buildConfigDiagnostics(badCfg, undefined, placeholderEnv);
    expect(badDiag.overallReady).toBe(false);
    expect(badDiag.variables.length).toBe(25);
    expect(badDiag.errors.some((e) => e.includes('SESSION_SECRET'))).toBe(true);
    expect(badDiag.errors.some((e) => e.includes('CREDENTIAL_ENCRYPTION_KEY'))).toBe(true);
    expect(badDiag.errors.some((e) => e.includes('Security secret reuse detected'))).toBe(true);
    expect(badDiag.errors.some((e) => e.includes('PI_API_KEY is required'))).toBe(true);

    // 2. Valid production configuration passes completely
    const validEnv: Record<string, string> = {
      NODE_ENV: 'production',
      APP_URL: 'https://api.pitradeconnect.example',
      ALLOWED_ORIGINS: 'https://testnet.pi-trade-connect.site,https://api.pitradeconnect.example',
      DATABASE_PATH: '/app/data/pi-trade-connect.db',
      SESSION_SECRET: crypto.randomBytes(32).toString('hex'),
      COOKIE_SECRET: crypto.randomBytes(32).toString('hex'),
      WEBHOOK_SIGNING_SECRET: crypto.randomBytes(32).toString('hex'),
      CREDENTIAL_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
      PI_NETWORK_MODE: 'testnet_live',
      PI_API_KEY: 'pi_test_server_secret_key_value_0123456789',
      PI_APP_ID: 'pi-trade-connect-testnet',
      PI_OAUTH_CLIENT_ID: 'oauth_client_testnet_abc',
      VITE_API_BASE_URL: 'https://api.pitradeconnect.example',
    };

    const goodCfg = loadRuntimeConfig(validEnv);
    const goodDiag = buildConfigDiagnostics(goodCfg, undefined, validEnv);
    expect(goodDiag.overallReady).toBe(true);
    expect(goodDiag.errors).toEqual([]);
    expect(goodDiag.variables.length).toBe(25);
    const oauthItem = goodDiag.variables.find((v) => v.name === 'PI_OAUTH_CLIENT_ID');
    expect(oauthItem).toMatchObject({ configured: true, valid: true, status: 'CONFIGURED' });
    const pubValid = buildPublicClientConfig(goodCfg);
    expect(pubValid.piOauthConfigured).toBe(true);
    expect(pubValid.piCredentialsConfigured.oauthClientId).toBe(true);
    expect(pubValid.piOauthCallbackUrl).toBe('https://api.pitradeconnect.example/signin/callback');
    expect(goodDiag.piNetwork.effectiveMode).toBe('testnet_live');
    expect(goodDiag.piNetwork.piSdkSandboxMode).toBe(true); // Testnet uses Pi SDK sandbox: true
    expect(goodDiag.piNetwork.sandboxHarnessActive).toBe(false); // Real Testnet never activates sandbox harness
    expect(goodDiag.complianceGates.mainnetCommercialReady).toBe(false);
    // Ensure diagnostic report NEVER leaks secret strings
    const serialized = JSON.stringify(goodDiag);
    expect(serialized).not.toContain(validEnv.SESSION_SECRET);
    expect(serialized).not.toContain(validEnv.COOKIE_SECRET);
    expect(serialized).not.toContain(validEnv.WEBHOOK_SIGNING_SECRET);
    expect(serialized).not.toContain(validEnv.CREDENTIAL_ENCRYPTION_KEY);
    expect(serialized).not.toContain(validEnv.PI_API_KEY);
  });

  it('decouples AES-256-GCM encryption from WEBHOOK_SIGNING_SECRET and supports zero-downtime key rotation', () => {
    const prevCred = process.env.CREDENTIAL_ENCRYPTION_KEY;
    const prevLegacy = process.env.CREDENTIAL_ENCRYPTION_LEGACY_KEYS;
    const prevWebhook = process.env.WEBHOOK_SIGNING_SECRET;
    const prevSession = process.env.SESSION_SECRET;
    const prevCookie = process.env.COOKIE_SECRET;

    try {
      // Phase A: Legacy ciphertext encrypted only with WEBHOOK_SIGNING_SECRET before CREDENTIAL_ENCRYPTION_KEY existed
      delete process.env.CREDENTIAL_ENCRYPTION_KEY;
      delete process.env.CREDENTIAL_ENCRYPTION_LEGACY_KEYS;
      process.env.WEBHOOK_SIGNING_SECRET = 'legacy_webhook_secret_' + crypto.randomBytes(16).toString('hex');
      const legacyCiphertext = encryptSecret('whsec_merchant_endpoint_alpha');
      expect(decryptSecret(legacyCiphertext)).toBe('whsec_merchant_endpoint_alpha');

      // Phase B: Introduce dedicated CREDENTIAL_ENCRYPTION_KEY and move old webhook secret to LEGACY_KEYS -> rotate runtime secrets
      const masterKey1 = crypto.randomBytes(32).toString('hex');
      process.env.CREDENTIAL_ENCRYPTION_KEY = masterKey1;
      process.env.CREDENTIAL_ENCRYPTION_LEGACY_KEYS = process.env.WEBHOOK_SIGNING_SECRET;
      process.env.WEBHOOK_SIGNING_SECRET = crypto.randomBytes(32).toString('hex');
      process.env.SESSION_SECRET = crypto.randomBytes(32).toString('hex');
      process.env.COOKIE_SECRET = crypto.randomBytes(32).toString('hex');

      expect(decryptSecret(legacyCiphertext)).toBe('whsec_merchant_endpoint_alpha');
      const upgradedCiphertext = reencryptSecret(legacyCiphertext)!;
      expect(upgradedCiphertext).not.toBe(legacyCiphertext);

      // Phase C: Rotate WEBHOOK_SIGNING_SECRET / SESSION_SECRET / COOKIE_SECRET again without legacy list -> dedicated key still decrypts!
      delete process.env.CREDENTIAL_ENCRYPTION_LEGACY_KEYS;
      process.env.WEBHOOK_SIGNING_SECRET = crypto.randomBytes(32).toString('hex');
      process.env.SESSION_SECRET = crypto.randomBytes(32).toString('hex');
      process.env.COOKIE_SECRET = crypto.randomBytes(32).toString('hex');
      expect(decryptSecret(upgradedCiphertext)).toBe('whsec_merchant_endpoint_alpha');

      // Phase D: Rotate CREDENTIAL_ENCRYPTION_KEY cleanly using CREDENTIAL_ENCRYPTION_LEGACY_KEYS
      const masterKey2 = crypto.randomBytes(32).toString('hex');
      process.env.CREDENTIAL_ENCRYPTION_LEGACY_KEYS = masterKey1;
      process.env.CREDENTIAL_ENCRYPTION_KEY = masterKey2;
      expect(decryptSecret(upgradedCiphertext)).toBe('whsec_merchant_endpoint_alpha');
    } finally {
      if (prevCred === undefined) delete process.env.CREDENTIAL_ENCRYPTION_KEY;
      else process.env.CREDENTIAL_ENCRYPTION_KEY = prevCred;
      if (prevLegacy === undefined) delete process.env.CREDENTIAL_ENCRYPTION_LEGACY_KEYS;
      else process.env.CREDENTIAL_ENCRYPTION_LEGACY_KEYS = prevLegacy;
      if (prevWebhook === undefined) delete process.env.WEBHOOK_SIGNING_SECRET;
      else process.env.WEBHOOK_SIGNING_SECRET = prevWebhook;
      if (prevSession === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = prevSession;
      if (prevCookie === undefined) delete process.env.COOKIE_SECRET;
      else process.env.COOKIE_SECRET = prevCookie;
    }
  });

  it('strictly blocks sandbox harness fallback, sandbox tokens, and sandbox payment IDs in testnet_live & mainnet modes', async () => {
    const liveUnconfigured = new PiNetworkClient({
      mode: 'testnet_live',
      apiKey: 'replace-with-key', // placeholder rejected!
    });
    expect(liveUnconfigured.isSandboxHarnessActive()).toBe(false);
    expect(liveUnconfigured.hasApiKeyConfigured()).toBe(false);

    await expect(liveUnconfigured.verifyUserAccessToken('pi_sandbox_token_123456')).rejects.toThrow(/rejected/);
    await expect(liveUnconfigured.getPayment('pi_sandbox_abc12345')).rejects.toThrow(/strictly rejected/);
    await expect(liveUnconfigured.approvePayment('pi_real_live_id_1')).rejects.toThrow(/PI_API_KEY is required/);

    const pub = buildPublicClientConfig(
      loadRuntimeConfig({ PI_NETWORK_MODE: 'mainnet', PI_APP_ID: 'app-prod', PI_API_KEY: 'live-k' })
    );
    expect(pub.piSdkSandboxMode).toBe(false);
    expect(pub.sandboxHarnessActive).toBe(false);
    expect(pub.piAppId).toBe('app-prod');
  });

  describe('API runtime config diagnostics, WooCommerce credential persistence, and live mode HTTP guards', () => {
    let server: http.Server;
    let mockPiServer: http.Server;
    let baseUrl = '';
    const db = openConfiguredDatabase(':memory:');
    const prevPiKey = process.env.PI_API_KEY;
    const prevPiAppId = process.env.PI_APP_ID;
    const prevCredKey = process.env.CREDENTIAL_ENCRYPTION_KEY;

    beforeAll(async () => {
      process.env.CREDENTIAL_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
      delete process.env.PI_API_KEY;
      delete process.env.PI_APP_ID;

      mockPiServer = http.createServer((req, res) => {
        if (req.url?.endsWith('/me')) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        res.writeHead(404).end();
      });
      await new Promise<void>((resolve) => mockPiServer.listen(0, '127.0.0.1', () => resolve()));
      const piPort = (mockPiServer.address() as { port: number }).port;

      const liveNoKeyClient = new PiNetworkClient({
        mode: 'testnet_live',
        apiBaseUrl: `http://127.0.0.1:${piPort}/v2`,
        apiKey: '',
      });

      const { app } = createApiApp({ db, piClient: liveNoKeyClient });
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
      await new Promise<void>((resolve) => mockPiServer.close(() => resolve()));
      db.close();
      if (prevPiKey === undefined) delete process.env.PI_API_KEY;
      else process.env.PI_API_KEY = prevPiKey;
      if (prevPiAppId === undefined) delete process.env.PI_APP_ID;
      else process.env.PI_APP_ID = prevPiAppId;
      if (prevCredKey === undefined) delete process.env.CREDENTIAL_ENCRYPTION_KEY;
      else process.env.CREDENTIAL_ENCRYPTION_KEY = prevCredKey;
    });

    it('enforces public config safety, rejects sandbox payments in live mode, guards admin mode switches, and probes Pi host', async () => {
      // 1. Public config & health return safe booleans with zero secrets
      const pubRes = await fetch(`${baseUrl}/api/v1/config/public`);
      expect(pubRes.status).toBe(200);
      const pubJson = (await pubRes.json()) as {
        piNetworkMode: string;
        piSdkSandboxMode: boolean;
        sandboxHarnessActive: boolean;
        piCredentialsConfigured: { appId: boolean; serverApiKey: boolean };
      };
      expect(pubJson.piNetworkMode).toBe('testnet_live');
      expect(pubJson.piSdkSandboxMode).toBe(true);
      expect(pubJson.sandboxHarnessActive).toBe(false);
      expect(pubJson.piCredentialsConfigured.serverApiKey).toBe(false);

      // 2. Register merchant + WooCommerce store + product + external order
      const merchRes = await fetch(`${baseUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'live-config-merch@example.com',
          password: 'MerchPassword123!',
          fullName: 'Live Config Merch',
          accountType: 'MERCHANT',
          businessName: 'Woo Live Store',
        }),
      });
      expect(merchRes.status).toBe(201);
      const merchCookie = merchRes.headers.get('set-cookie')!;
      const merchJson = (await merchRes.json()) as { csrfToken: string; user: { id: string } };

      const storeRes = await fetch(`${baseUrl}/api/v1/merchants/stores`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: merchCookie, 'X-CSRF-Token': merchJson.csrfToken },
        body: JSON.stringify({
          platform: 'WOOCOMMERCE',
          storeName: 'Production Woo Store',
          storeUrl: 'https://shop.example.com',
        }),
      });
      expect(storeRes.status).toBe(201);
      const { id: storeId } = (await storeRes.json()) as { id: string };

      const apiKeyRes = await fetch(`${baseUrl}/api/v1/merchants/api-keys`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: merchCookie, 'X-CSRF-Token': merchJson.csrfToken },
        body: JSON.stringify({ label: 'Woo Plugin Key', environment: 'TESTNET' }),
      });
      expect(apiKeyRes.status).toBe(201);
      const { apiKey } = (await apiKeyRes.json()) as { apiKey: string };

      const orderRes = await fetch(`${baseUrl}/api/v1/commerce/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          listingType: 'EXTERNAL_CART',
          storeId,
          externalOrderId: 'WC-LIVE-101',
          externalAmountPi: '15.0',
          externalTitle: 'WooCommerce Live Guard Test',
          buyerEmail: 'wc-buyer@example.com',
          sourcePlatform: 'WOOCOMMERCE',
        }),
      });
      expect(orderRes.status).toBe(201);
      const { order } = (await orderRes.json()) as { order: { id: string; guestCheckoutToken?: string } };
      const guestHeaders = {
        'Content-Type': 'application/json',
        'X-Guest-Checkout-Token': order.guestCheckoutToken || '',
      };

      // 3. Sandbox payment ID rejected with 400 in testnet_live mode
      const rejSandboxPay = await fetch(`${baseUrl}/api/v1/payments/create`, {
        method: 'POST',
        headers: guestHeaders,
        body: JSON.stringify({ orderId: order.id, piPaymentId: 'pi_sandbox_fake_999' }),
      });
      expect(rejSandboxPay.status).toBe(400);
      const rejJson = (await rejSandboxPay.json()) as { error: string };
      expect(rejJson.error).toBe('SANDBOX_PAYLOAD_REJECTED_IN_LIVE_MODE');

      // 4. Real-shaped payment ID in live mode without PI_API_KEY returns 503 PI_API_KEY_NOT_CONFIGURED
      const unconfiguredPay = await fetch(`${baseUrl}/api/v1/payments/create`, {
        method: 'POST',
        headers: guestHeaders,
        body: JSON.stringify({ orderId: order.id, piPaymentId: 'pi_real_live_attempt_101' }),
      });
      expect(unconfiguredPay.status).toBe(503);
      const uncfgJson = (await unconfiguredPay.json()) as { error: string };
      expect(uncfgJson.error).toBe('PI_API_KEY_NOT_CONFIGURED');

      // 5. Admin config diagnostics, mode credential guard & Pi host probe
      const adminRes = await fetch(`${baseUrl}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'author.farhanfaiz@gmail.com',
          password: 'AdminPassword123!',
          fullName: 'Env Super Admin',
          accountType: 'BUYER',
        }),
      });
      const adminCookie = adminRes.headers.get('set-cookie')!;
      const adminJson = (await adminRes.json()) as { csrfToken: string; user: { id: string } };
      db.prepare("UPDATE users SET role = 'SUPER_ADMIN', email_verified = 1 WHERE id = ?").run(adminJson.user.id);

      const mfaSetupRes = await fetch(`${baseUrl}/api/v1/auth/mfa/setup`, {
        method: 'POST',
        headers: { Cookie: adminCookie, 'X-CSRF-Token': adminJson.csrfToken },
      });
      const { secret: adminMfaSecret } = (await mfaSetupRes.json()) as { secret: string };
      await fetch(`${baseUrl}/api/v1/auth/mfa/enable`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie, 'X-CSRF-Token': adminJson.csrfToken },
        body: JSON.stringify({ code: generateTotpCode(adminMfaSecret) }),
      });

      const diagRes = await fetch(`${baseUrl}/api/v1/admin/config-status`, {
        headers: { Cookie: adminCookie },
      });
      expect(diagRes.status).toBe(200);
      const diagJson = (await diagRes.json()) as { variables: Array<{ name: string }> };
      expect(diagJson.variables.length).toBe(25);

      // Cannot switch to mainnet or testnet_live without server credentials
      const guardMainnet = await fetch(`${baseUrl}/api/v1/admin/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie, 'X-CSRF-Token': adminJson.csrfToken },
        body: JSON.stringify({
          key: 'pi_network_mode',
          value: 'mainnet',
          reason: 'Attempting mainnet activation without keys',
          mfaCode: generateTotpCode(adminMfaSecret, 1),
        }),
      });
      expect(guardMainnet.status).toBe(400);
      expect(((await guardMainnet.json()) as { error: string }).error).toBe('PI_MAINNET_CREDENTIALS_REQUIRED');

      const probeRes = await fetch(`${baseUrl}/api/v1/admin/pi-connectivity-check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie, 'X-CSRF-Token': adminJson.csrfToken },
        body: JSON.stringify({}),
      });
      expect(probeRes.status).toBe(200);
      const probeJson = (await probeRes.json()) as { reachable: boolean; httpStatus: number };
      expect(probeJson.reachable).toBe(true);
      expect(probeJson.httpStatus).toBe(401);

      // 6. Explicit live PI_NETWORK_MODE in env must not be downgraded by stale DB system_settings row
      db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('pi_network_mode', 'testnet_sandbox')").run();
      const liveEnvCfg = loadRuntimeConfig({
        NODE_ENV: 'production',
        PI_NETWORK_MODE: 'testnet_live',
        PI_API_KEY: 'live_key_value_for_mode_check_123456',
      });
      expect(resolveEffectivePiMode(liveEnvCfg, db).effectiveMode).toBe('testnet_live');
    });
  });
});
