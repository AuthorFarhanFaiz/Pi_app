import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { OFFICIAL_PI_API_BASE_URL } from '../../../../packages/shared/src/pi-constants.ts';
import { isPlaceholderSecretValue } from '../../../../packages/security/src/crypto.ts';
import type { PiNetworkMode } from '../../../../packages/payment-core/src/pi-network-client.ts';

export interface RuntimeConfig {
  nodeEnv: 'development' | 'production' | 'test';
  isProduction: boolean;
  port: number;
  appUrl: string;
  databasePath: string;
  sessionSecret: string;
  cookieSecret: string;
  webhookSigningSecret: string;
  credentialEncryptionKeyConfigured: boolean;
  securitySecretsReady: boolean;
  allowedOrigins: string[];
  webauthnOrigin: string | null;
  webauthnRpId: string | null;
  piNetworkMode: PiNetworkMode;
  piApiBaseUrl: string;
  piApiKey: string;
  piAppId: string;
  piOauthClientId: string;
  enableCustodialA2uPayouts: boolean;
  enableTestnetA2uEligibility: boolean;
  piTestnetWalletSeedConfigured: boolean;
  piA2uNodeServiceSecret: string;
  enableHighValuePayments: boolean;
  highValueThresholdStroops: number;
  singleTxMaxStroops: number;
  requireManualReviewAboveStroops: number;
  viteApiBaseUrl: string;
}

export type EnvVarScope =
  | 'BACKEND_SECRET'
  | 'BACKEND_CONFIG'
  | 'PUBLIC_RUNTIME'
  | 'FRONTEND_BUILD';

export type EnvVarStatus =
  | 'CONFIGURED'
  | 'DERIVED'
  | 'DEFAULT'
  | 'MISSING'
  | 'PLACEHOLDER'
  | 'WARNING';

export interface EnvVarAuditItem {
  name: string;
  category: 'Core' | 'Security' | 'WebAuthn' | 'Pi Network' | 'Compliance' | 'CORS & Frontend';
  scope: EnvVarScope;
  requiredInProduction: boolean;
  configured: boolean;
  valid: boolean;
  status: EnvVarStatus;
  source: 'env' | 'derived-from-app-url' | 'ephemeral-dev' | 'default' | 'placeholder' | 'missing';
  note: string;
}

export interface ConfigDiagnosticsReport {
  overallReady: boolean;
  version: string;
  nodeEnv: string;
  runtime: {
    architecture: 'node-express-sqlite';
    cloudflareWorkersNote: string;
  };
  piNetwork: {
    effectiveMode: PiNetworkMode;
    envMode: PiNetworkMode;
    dbMode: string | null;
    piSdkSandboxMode: boolean;
    sandboxHarnessActive: boolean;
    appIdConfigured: boolean;
    appId: string;
    serverApiKeyConfigured: boolean;
    apiBaseUrl: string;
    testnetWalletSeedConfigured: boolean;
  };
  complianceGates: {
    highValuePaymentsEnabled: boolean;
    custodialA2uPayoutsEnabled: boolean;
    testnetA2uEligibilityEnabled: boolean;
    mainnetCommercialReady: boolean;
  };
  errors: string[];
  warnings: string[];
  variables: EnvVarAuditItem[];
}

export interface PublicClientConfig {
  version: string;
  appUrl: string;
  piAppId: string;
  piOauthClientId: string;
  piOauthConfigured: boolean;
  piOauthReady: boolean;
  piOauthCallbackUrl: string;
  piNetworkMode: PiNetworkMode;
  piSdkSandboxMode: boolean;
  sandboxHarnessActive: boolean;
  piCredentialsConfigured: {
    appId: boolean;
    serverApiKey: boolean;
    oauthClientId: boolean;
  };
  highValuePaymentsEnabled: boolean;
  custodialA2uPayoutsEnabled: boolean;
  downloadsReady: boolean;
  emailDeliveryConfigured: boolean;
  aiProviderConfigured: boolean;
}

// Per-process ephemeral secrets when non-production env lacks explicit secrets.
// Never hardcoded across deployments, and never silently treated as production-ready.
const EPHEMERAL_DEV_SECRETS = {
  session: crypto.randomBytes(32).toString('hex'),
  cookie: crypto.randomBytes(32).toString('hex'),
  webhook: crypto.randomBytes(32).toString('hex'),
};

function parseValidUrlOrigin(raw: string | undefined): { origin: string; hostname: string; protocol: string } | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return {
      origin: parsed.origin,
      hostname: parsed.hostname,
      protocol: parsed.protocol,
    };
  } catch {
    return null;
  }
}

export function normalizePiNetworkMode(raw: string | undefined): PiNetworkMode {
  if (raw === 'testnet_live' || raw === 'mainnet' || raw === 'testnet_sandbox') {
    return raw;
  }
  return 'testnet_sandbox';
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

export function loadRuntimeConfig(env: Record<string, string | undefined> = process.env): RuntimeConfig {
  const rawNodeEnv = (env.NODE_ENV || 'development').trim().toLowerCase();
  const nodeEnv: 'development' | 'production' | 'test' =
    rawNodeEnv === 'production' ? 'production' : rawNodeEnv === 'test' ? 'test' : 'development';
  const isProduction = nodeEnv === 'production';

  const port = parsePositiveInt(env.PORT, 3000);
  const parsedAppUrl = parseValidUrlOrigin(env.APP_URL);
  const appUrl = parsedAppUrl?.origin || `http://localhost:${port}`;

  const rawSession = env.SESSION_SECRET?.trim() || '';
  const rawCookie = env.COOKIE_SECRET?.trim() || '';
  const rawWebhook = env.WEBHOOK_SIGNING_SECRET?.trim() || '';
  const rawCredKey = env.CREDENTIAL_ENCRYPTION_KEY?.trim() || '';

  const sessionSecret =
    rawSession && !isPlaceholderSecretValue(rawSession) ? rawSession : EPHEMERAL_DEV_SECRETS.session;
  const cookieSecret =
    rawCookie && !isPlaceholderSecretValue(rawCookie) ? rawCookie : EPHEMERAL_DEV_SECRETS.cookie;
  const webhookSigningSecret =
    rawWebhook && !isPlaceholderSecretValue(rawWebhook) ? rawWebhook : EPHEMERAL_DEV_SECRETS.webhook;

  const explicitOrigins = (env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const originSet = new Set<string>(explicitOrigins);
  if (parsedAppUrl?.origin) {
    originSet.add(parsedAppUrl.origin);
  }
  if (originSet.size === 0) {
    originSet.add(`http://localhost:${port}`);
  }

  const parsedWebAuthnOrigin = parseValidUrlOrigin(env.WEBAUTHN_ORIGIN);
  const webauthnOrigin = parsedWebAuthnOrigin?.origin || parsedAppUrl?.origin || null;

  let webauthnRpId = env.WEBAUTHN_RP_ID?.trim() || null;
  if (!webauthnRpId && webauthnOrigin) {
    try {
      webauthnRpId = new URL(webauthnOrigin).hostname;
    } catch {
      webauthnRpId = null;
    }
  }

  const rawPiKey = env.PI_API_KEY?.trim() || '';
  const piApiKey = rawPiKey && !isPlaceholderSecretValue(rawPiKey) ? rawPiKey : '';

  const rawPiAppId = env.PI_APP_ID?.trim() || '';
  const piAppId = rawPiAppId && !isPlaceholderSecretValue(rawPiAppId) ? rawPiAppId : '';

  const rawPiOauthClientId = env.PI_OAUTH_CLIENT_ID?.trim() || '';
  const piOauthClientId =
    rawPiOauthClientId && !isPlaceholderSecretValue(rawPiOauthClientId) ? rawPiOauthClientId : '';

  const piApiBaseUrl = (env.PI_API_BASE_URL?.trim() || OFFICIAL_PI_API_BASE_URL).replace(/\/+$/, '');

  const hasValidSecret = (raw: string) => Boolean(raw && raw.length >= 32 && !isPlaceholderSecretValue(raw));
  const rawSecretSet = [rawSession, rawCookie, rawWebhook, rawCredKey];
  const securitySecretsReady =
    !isProduction || (rawSecretSet.every(hasValidSecret) && new Set(rawSecretSet).size === 4);

  const rawTestnetSeed = env.PI_TESTNET_WALLET_PRIVATE_SEED?.trim() || '';
  const piTestnetWalletSeedConfigured =
    Boolean(rawTestnetSeed) && !isPlaceholderSecretValue(rawTestnetSeed) && /^S[A-Z2-7]{55}$/.test(rawTestnetSeed);
  const rawA2uNodeSecret = env.PI_A2U_NODE_SERVICE_SECRET?.trim() || '';
  const piA2uNodeServiceSecret =
    rawA2uNodeSecret && !isPlaceholderSecretValue(rawA2uNodeSecret) ? rawA2uNodeSecret : '';

  const piNetworkMode = normalizePiNetworkMode(env.PI_NETWORK_MODE?.trim());

  return {
    nodeEnv,
    isProduction,
    port,
    appUrl,
    databasePath: env.DATABASE_PATH?.trim() || './data/pi-trade-connect.db',
    sessionSecret,
    cookieSecret,
    webhookSigningSecret,
    credentialEncryptionKeyConfigured: Boolean(rawCredKey && !isPlaceholderSecretValue(rawCredKey)),
    securitySecretsReady,
    allowedOrigins: Array.from(originSet),
    webauthnOrigin,
    webauthnRpId,
    piNetworkMode,
    piApiBaseUrl,
    piApiKey,
    piAppId,
    piOauthClientId,
    enableCustodialA2uPayouts: env.ENABLE_CUSTODIAL_A2U_PAYOUTS === 'true',
    enableTestnetA2uEligibility: piNetworkMode !== 'mainnet' && env.ENABLE_TESTNET_A2U_ELIGIBILITY === 'true',
    piTestnetWalletSeedConfigured,
    piA2uNodeServiceSecret,
    enableHighValuePayments: env.ENABLE_HIGH_VALUE_PAYMENTS === 'true',
    highValueThresholdStroops: parsePositiveInt(env.HIGH_VALUE_THRESHOLD_STROOPS, 10_000_000_000),
    singleTxMaxStroops: parsePositiveInt(env.SINGLE_TX_MAX_STROOPS, 50_000_000_000),
    requireManualReviewAboveStroops: parsePositiveInt(env.REQUIRE_MANUAL_REVIEW_ABOVE_STROOPS, 5_000_000_000),
    viteApiBaseUrl: env.VITE_API_BASE_URL?.trim() || '',
  };
}

export function getSessionSecret(): string {
  return loadRuntimeConfig().sessionSecret;
}

export function resolveEffectivePiMode(
  config: RuntimeConfig,
  db?: Database.Database
): { effectiveMode: PiNetworkMode; dbMode: string | null } {
  let dbMode: string | null = null;
  if (db) {
    try {
      const row = db
        .prepare("SELECT value FROM system_settings WHERE key = 'pi_network_mode'")
        .get() as { value: string } | undefined;
      if (row?.value) dbMode = row.value;
    } catch {
      // Ignore during bootstrap before migrations
    }
  }
  // Explicit PI_NETWORK_MODE in env takes precedence if set to a non-default live mode,
  // otherwise use DB system_settings or normalized env mode.
  const effectiveMode =
    config.piNetworkMode !== 'testnet_sandbox'
      ? config.piNetworkMode
      : normalizePiNetworkMode(dbMode || config.piNetworkMode);
  return { effectiveMode, dbMode };
}

export function buildPublicClientConfig(
  config: RuntimeConfig,
  db?: Database.Database,
  overridePiMode?: PiNetworkMode,
  overrideSandboxHarness?: boolean,
  options?: { downloadsReady?: boolean; env?: Record<string, string | undefined> }
): PublicClientConfig {
  const { effectiveMode } = resolveEffectivePiMode(config, db);
  const mode = overridePiMode || effectiveMode;

  let highValuePaymentsEnabled = config.enableHighValuePayments;
  let custodialA2uPayoutsEnabled = config.enableCustodialA2uPayouts;
  if (db) {
    try {
      const hv = db.prepare("SELECT value FROM system_settings WHERE key = 'high_value_payments_enabled'").get() as
        | { value: string }
        | undefined;
      const a2u = db.prepare("SELECT value FROM system_settings WHERE key = 'custodial_a2u_payouts_enabled'").get() as
        | { value: string }
        | undefined;
      if (hv) highValuePaymentsEnabled = hv.value === 'true';
      if (a2u) custodialA2uPayoutsEnabled = a2u.value === 'true';
    } catch {
      // fallback to env flags
    }
  }

  // Official Pi SDK v2 uses sandbox: true for BOTH testnet_sandbox and testnet_live;
  // sandbox: false is ONLY for Mainnet.
  const piSdkSandboxMode = mode !== 'mainnet';
  const sandboxHarnessActive =
    typeof overrideSandboxHarness === 'boolean'
      ? overrideSandboxHarness
      : mode === 'testnet_sandbox' && !config.piApiKey;

  const envSrc = options?.env ?? process.env;
  const rawGeminiKey = envSrc.GEMINI_API_KEY?.trim() || '';
  const rawAiKey = envSrc.AI_API_KEY?.trim() || '';
  const aiProviderConfigured = Boolean(
    (rawGeminiKey && !isPlaceholderSecretValue(rawGeminiKey)) ||
      (rawAiKey && !isPlaceholderSecretValue(rawAiKey))
  );

  return {
    version: '1.0.1',
    appUrl: config.appUrl,
    piAppId: config.piAppId,
    piOauthClientId: config.piOauthClientId,
    piOauthConfigured: Boolean(config.piOauthClientId),
    piOauthReady: Boolean(config.piOauthClientId) || (!config.isProduction && sandboxHarnessActive),
    piOauthCallbackUrl: `${config.appUrl}/signin/callback`,
    piNetworkMode: mode,
    piSdkSandboxMode,
    sandboxHarnessActive,
    piCredentialsConfigured: {
      appId: Boolean(config.piAppId),
      serverApiKey: Boolean(config.piApiKey),
      oauthClientId: Boolean(config.piOauthClientId),
    },
    highValuePaymentsEnabled,
    custodialA2uPayoutsEnabled,
    downloadsReady: Boolean(options?.downloadsReady),
    emailDeliveryConfigured: false,
    aiProviderConfigured,
  };
}

export function buildConfigDiagnostics(
  config: RuntimeConfig,
  db?: Database.Database,
  env: Record<string, string | undefined> = process.env,
  overridePiMode?: PiNetworkMode,
  overrideSandboxHarness?: boolean
): ConfigDiagnosticsReport {
  const publicCfg = buildPublicClientConfig(config, db, overridePiMode, overrideSandboxHarness, { env });
  const { dbMode } = resolveEffectivePiMode(config, db);
  const errors: string[] = [];
  const warnings: string[] = [];
  const variables: EnvVarAuditItem[] = [];

  const checkSecretVar = (
    name: string,
    rawVal: string | undefined,
    category: EnvVarAuditItem['category'],
    requiredInProduction: boolean,
    note: string
  ) => {
    const trimmed = rawVal?.trim() || '';
    const isPlaceholder = isPlaceholderSecretValue(trimmed);
    const configured = Boolean(trimmed) && !isPlaceholder;
    const strongLength = trimmed.length >= 32;
    const valid = configured && strongLength;

    let status: EnvVarStatus = 'CONFIGURED';
    let source: EnvVarAuditItem['source'] = 'env';

    if (!trimmed) {
      status = config.isProduction && requiredInProduction ? 'MISSING' : 'WARNING';
      source = config.isProduction ? 'missing' : 'ephemeral-dev';
    } else if (isPlaceholder) {
      status = 'PLACEHOLDER';
      source = 'placeholder';
    } else if (!strongLength) {
      status = 'WARNING';
      source = 'env';
    }

    if (config.isProduction && requiredInProduction && !valid) {
      errors.push(`${name} must be a unique cryptographically strong secret (at least 32 characters) in production.`);
    } else if (!configured && !config.isProduction) {
      warnings.push(`${name} is using an ephemeral development value (safe for local dev only).`);
    } else if (configured && !strongLength) {
      warnings.push(`${name} is shorter than 32 characters; rotate to a 64-hex CSPRNG secret.`);
    }

    variables.push({
      name,
      category,
      scope: 'BACKEND_SECRET',
      requiredInProduction,
      configured,
      valid,
      status,
      source,
      note,
    });
  };

  // 1. APP_URL
  const parsedAppUrl = parseValidUrlOrigin(env.APP_URL);
  const appUrlIsHttps = parsedAppUrl?.protocol === 'https:';
  const appUrlValid = Boolean(parsedAppUrl) && (!config.isProduction || appUrlIsHttps);
  if (config.isProduction && !appUrlValid) {
    errors.push('APP_URL must be set to a valid public https:// origin in production.');
  }
  variables.push({
    name: 'APP_URL',
    category: 'Core',
    scope: 'PUBLIC_RUNTIME',
    requiredInProduction: true,
    configured: Boolean(parsedAppUrl),
    valid: appUrlValid,
    status: !parsedAppUrl ? (config.isProduction ? 'MISSING' : 'DEFAULT') : appUrlValid ? 'CONFIGURED' : 'WARNING',
    source: parsedAppUrl ? 'env' : 'default',
    note: 'Canonical public HTTPS URL used for CORS, WebAuthn origin/RP fallback, and deployment diagnostics.',
  });

  // 2. PORT
  variables.push({
    name: 'PORT',
    category: 'Core',
    scope: 'BACKEND_CONFIG',
    requiredInProduction: false,
    configured: Boolean(env.PORT),
    valid: config.port > 0 && config.port <= 65535,
    status: env.PORT ? 'CONFIGURED' : 'DEFAULT',
    source: env.PORT ? 'env' : 'default',
    note: `Express server listen port (currently ${config.port}).`,
  });

  // 3. NODE_ENV
  variables.push({
    name: 'NODE_ENV',
    category: 'Core',
    scope: 'BACKEND_CONFIG',
    requiredInProduction: true,
    configured: Boolean(env.NODE_ENV),
    valid: true,
    status: env.NODE_ENV ? 'CONFIGURED' : 'DEFAULT',
    source: env.NODE_ENV ? 'env' : 'default',
    note: `Active Node runtime mode (${config.nodeEnv}).`,
  });

  // 4. DATABASE_PATH
  variables.push({
    name: 'DATABASE_PATH',
    category: 'Core',
    scope: 'BACKEND_CONFIG',
    requiredInProduction: true,
    configured: Boolean(env.DATABASE_PATH?.trim()),
    valid: Boolean(config.databasePath),
    status: env.DATABASE_PATH?.trim() ? 'CONFIGURED' : 'DEFAULT',
    source: env.DATABASE_PATH?.trim() ? 'env' : 'default',
    note: 'SQLite WAL database path on persistent disk (requires Node runtime with attached volume, not Worker isolates).',
  });

  // 5-8. Independent Cryptographic Secrets
  checkSecretVar(
    'SESSION_SECRET',
    env.SESSION_SECRET,
    'Security',
    true,
    'Cryptographic HMAC secret binding session-scoped CSRF tokens and challenge integrity.'
  );
  checkSecretVar(
    'COOKIE_SECRET',
    env.COOKIE_SECRET,
    'Security',
    true,
    'Cookie parser signing secret (must be independent from SESSION_SECRET and WEBHOOK_SIGNING_SECRET).'
  );
  checkSecretVar(
    'WEBHOOK_SIGNING_SECRET',
    env.WEBHOOK_SIGNING_SECRET,
    'Security',
    true,
    'Default HMAC-SHA256 fallback key for outbound webhook signing (decoupled from DB credential encryption).'
  );
  checkSecretVar(
    'CREDENTIAL_ENCRYPTION_KEY',
    env.CREDENTIAL_ENCRYPTION_KEY,
    'Security',
    true,
    'Dedicated AES-256-GCM master key for encrypting stored merchant secrets so secret rotations do not break decryption.'
  );

  // Check secret reuse across security keys
  const distinctSecrets = new Map<string, string[]>();
  for (const keyName of ['SESSION_SECRET', 'COOKIE_SECRET', 'WEBHOOK_SIGNING_SECRET', 'CREDENTIAL_ENCRYPTION_KEY']) {
    const val = env[keyName]?.trim();
    if (val && !isPlaceholderSecretValue(val)) {
      const list = distinctSecrets.get(val) || [];
      list.push(keyName);
      distinctSecrets.set(val, list);
    }
  }
  for (const names of distinctSecrets.values()) {
    if (names.length > 1) {
      errors.push(`Security secret reuse detected across: ${names.join(', ')}. Generate independent random secrets for each.`);
    }
  }

  // 9. CREDENTIAL_ENCRYPTION_LEGACY_KEYS (optional)
  variables.push({
    name: 'CREDENTIAL_ENCRYPTION_LEGACY_KEYS',
    category: 'Security',
    scope: 'BACKEND_SECRET',
    requiredInProduction: false,
    configured: Boolean(env.CREDENTIAL_ENCRYPTION_LEGACY_KEYS?.trim()),
    valid: true,
    status: env.CREDENTIAL_ENCRYPTION_LEGACY_KEYS?.trim() ? 'CONFIGURED' : 'DEFAULT',
    source: env.CREDENTIAL_ENCRYPTION_LEGACY_KEYS?.trim() ? 'env' : 'default',
    note: 'Optional comma-separated previous encryption keys used during zero-downtime key rotation.',
  });

  // 10-11. WebAuthn
  const explicitRpId = env.WEBAUTHN_RP_ID?.trim();
  const rpIdValid = Boolean(config.webauthnRpId) && (!config.isProduction || config.webauthnRpId !== 'localhost');
  if (config.isProduction && !rpIdValid) {
    errors.push('WEBAUTHN_RP_ID must match your production domain (cannot be localhost in production).');
  }
  variables.push({
    name: 'WEBAUTHN_RP_ID',
    category: 'WebAuthn',
    scope: 'BACKEND_CONFIG',
    requiredInProduction: true,
    configured: Boolean(explicitRpId),
    valid: rpIdValid,
    status: explicitRpId ? (rpIdValid ? 'CONFIGURED' : 'WARNING') : config.webauthnRpId ? 'DERIVED' : 'MISSING',
    source: explicitRpId ? 'env' : config.webauthnRpId ? 'derived-from-app-url' : 'missing',
    note: `WebAuthn Relying Party domain (${config.webauthnRpId || 'unset'}).`,
  });

  const explicitWaOrigin = parseValidUrlOrigin(env.WEBAUTHN_ORIGIN);
  const waOriginValid =
    Boolean(config.webauthnOrigin) &&
    (!config.isProduction || config.webauthnOrigin!.startsWith('https://'));
  if (config.isProduction && !waOriginValid) {
    errors.push('WEBAUTHN_ORIGIN must be an explicit https:// origin in production.');
  }
  variables.push({
    name: 'WEBAUTHN_ORIGIN',
    category: 'WebAuthn',
    scope: 'BACKEND_CONFIG',
    requiredInProduction: true,
    configured: Boolean(explicitWaOrigin),
    valid: waOriginValid,
    status: explicitWaOrigin ? (waOriginValid ? 'CONFIGURED' : 'WARNING') : config.webauthnOrigin ? 'DERIVED' : 'MISSING',
    source: explicitWaOrigin ? 'env' : config.webauthnOrigin ? 'derived-from-app-url' : 'missing',
    note: `Expected biometric WebAuthn browser origin (${config.webauthnOrigin || 'unset'}).`,
  });

  // 12-15. Pi Network Configuration
  const envPiModeValid = ['testnet_sandbox', 'testnet_live', 'mainnet'].includes(
    (env.PI_NETWORK_MODE || 'testnet_sandbox').trim()
  );
  variables.push({
    name: 'PI_NETWORK_MODE',
    category: 'Pi Network',
    scope: 'PUBLIC_RUNTIME',
    requiredInProduction: true,
    configured: Boolean(env.PI_NETWORK_MODE?.trim()),
    valid: envPiModeValid,
    status: env.PI_NETWORK_MODE?.trim() ? (envPiModeValid ? 'CONFIGURED' : 'WARNING') : 'DEFAULT',
    source: env.PI_NETWORK_MODE?.trim() ? 'env' : 'default',
    note: `Effective mode: ${publicCfg.piNetworkMode} (Pi SDK sandbox flag: ${String(publicCfg.piSdkSandboxMode)}).`,
  });

  const parsedPiBase = parseValidUrlOrigin(config.piApiBaseUrl);
  const piBaseValid = Boolean(parsedPiBase) && (!config.isProduction || parsedPiBase!.protocol === 'https:');
  variables.push({
    name: 'PI_API_BASE_URL',
    category: 'Pi Network',
    scope: 'BACKEND_CONFIG',
    requiredInProduction: false,
    configured: Boolean(env.PI_API_BASE_URL?.trim()),
    valid: piBaseValid,
    status: env.PI_API_BASE_URL?.trim() ? (piBaseValid ? 'CONFIGURED' : 'WARNING') : 'DEFAULT',
    source: env.PI_API_BASE_URL?.trim() ? 'env' : 'default',
    note: `Pi Platform v2 endpoint (${config.piApiBaseUrl}).`,
  });

  const piKeyRaw = env.PI_API_KEY?.trim() || '';
  const piKeyRequired = publicCfg.piNetworkMode !== 'testnet_sandbox';
  const piKeyConfigured = Boolean(config.piApiKey);
  if (piKeyRequired && !piKeyConfigured) {
    errors.push(`PI_API_KEY is required when PI_NETWORK_MODE is "${publicCfg.piNetworkMode}".`);
  } else if (!piKeyConfigured) {
    warnings.push('PI_API_KEY is not configured; live Pi Testnet API verification is inactive (sandbox harness only).');
  }
  variables.push({
    name: 'PI_API_KEY',
    category: 'Pi Network',
    scope: 'BACKEND_SECRET',
    requiredInProduction: piKeyRequired,
    configured: piKeyConfigured,
    valid: piKeyRequired ? piKeyConfigured : true,
    status: isPlaceholderSecretValue(piKeyRaw)
      ? 'PLACEHOLDER'
      : piKeyConfigured
        ? 'CONFIGURED'
        : piKeyRequired
          ? 'MISSING'
          : 'WARNING',
    source: isPlaceholderSecretValue(piKeyRaw)
      ? 'placeholder'
      : piKeyConfigured
        ? 'env'
        : 'missing',
    note: 'Server-only Pi Developer Portal API key. Never exposed to browser clients or VITE_* env.',
  });

  const piAppIdRaw = env.PI_APP_ID?.trim() || '';
  const piAppRequired = publicCfg.piNetworkMode !== 'testnet_sandbox';
  const piAppConfigured = Boolean(config.piAppId);
  if (publicCfg.piNetworkMode === 'mainnet' && !piAppConfigured) {
    errors.push('PI_APP_ID must be configured with the approved Mainnet Pi Developer Portal App ID/Slug.');
  } else if (piAppRequired && !piAppConfigured) {
    warnings.push('PI_APP_ID should be set to your registered Pi Developer Portal App ID/Slug.');
  }
  variables.push({
    name: 'PI_APP_ID',
    category: 'Pi Network',
    scope: 'PUBLIC_RUNTIME',
    requiredInProduction: piAppRequired,
    configured: piAppConfigured,
    valid: piAppRequired ? piAppConfigured : true,
    status: isPlaceholderSecretValue(piAppIdRaw)
      ? 'PLACEHOLDER'
      : piAppConfigured
        ? 'CONFIGURED'
        : piAppRequired
          ? 'MISSING'
          : 'WARNING',
    source: isPlaceholderSecretValue(piAppIdRaw) ? 'placeholder' : piAppConfigured ? 'env' : 'missing',
    note: 'Public Pi Developer Portal App ID safely exposed via GET /api/v1/config/public for Pi SDK readiness.',
  });

  const piOauthRaw = env.PI_OAUTH_CLIENT_ID?.trim() || '';
  const piOauthConfigured = Boolean(config.piOauthClientId);
  if (!piOauthConfigured) {
    warnings.push(
      'PI_OAUTH_CLIENT_ID is not configured; browser "Sign in with Pi" OAuth 2.0 redirect is inactive unless sandbox mode is used.'
    );
  }
  variables.push({
    name: 'PI_OAUTH_CLIENT_ID',
    category: 'Pi Network',
    scope: 'BACKEND_CONFIG',
    requiredInProduction: false,
    configured: piOauthConfigured,
    valid: true,
    status: isPlaceholderSecretValue(piOauthRaw)
      ? 'PLACEHOLDER'
      : piOauthConfigured
        ? 'CONFIGURED'
        : 'WARNING',
    source: isPlaceholderSecretValue(piOauthRaw) ? 'placeholder' : piOauthConfigured ? 'env' : 'missing',
    note: `Pi Developer Portal OAuth 2.0 Client ID (callback URI: ${config.appUrl}/signin/callback).`,
  });

  // 16-20. Compliance Gates & Thresholds
  const complianceVars: Array<{ name: string; val: string | undefined; note: string }> = [
    {
      name: 'ENABLE_CUSTODIAL_A2U_PAYOUTS',
      val: env.ENABLE_CUSTODIAL_A2U_PAYOUTS,
      note: 'Must remain false until Pi Business KYB and custodial payout licensing are approved.',
    },
    {
      name: 'ENABLE_HIGH_VALUE_PAYMENTS',
      val: env.ENABLE_HIGH_VALUE_PAYMENTS,
      note: 'Must remain false until Mainnet liquidity, KYB, and risk controls are signed off.',
    },
    {
      name: 'HIGH_VALUE_THRESHOLD_STROOPS',
      val: env.HIGH_VALUE_THRESHOLD_STROOPS,
      note: `Threshold above which high-value gate triggers (${config.highValueThresholdStroops} stroops).`,
    },
    {
      name: 'SINGLE_TX_MAX_STROOPS',
      val: env.SINGLE_TX_MAX_STROOPS,
      note: `Hard single-transaction cap (${config.singleTxMaxStroops} stroops).`,
    },
    {
      name: 'REQUIRE_MANUAL_REVIEW_ABOVE_STROOPS',
      val: env.REQUIRE_MANUAL_REVIEW_ABOVE_STROOPS,
      note: `Manual risk review threshold (${config.requireManualReviewAboveStroops} stroops).`,
    },
    {
      name: 'ENABLE_TESTNET_A2U_ELIGIBILITY',
      val: env.ENABLE_TESTNET_A2U_ELIGIBILITY,
      note: 'Enables Testnet-only 5-wallet A2U eligibility disbursements on the isolated Node.js backend (blocked on Mainnet).',
    },
  ];
  for (const cv of complianceVars) {
    variables.push({
      name: cv.name,
      category: 'Compliance',
      scope: 'BACKEND_CONFIG',
      requiredInProduction: false,
      configured: Boolean(cv.val?.trim()),
      valid: true,
      status: cv.val?.trim() ? 'CONFIGURED' : 'DEFAULT',
      source: cv.val?.trim() ? 'env' : 'default',
      note: cv.note,
    });
  }

  const rawTestnetSeed = env.PI_TESTNET_WALLET_PRIVATE_SEED?.trim() || '';
  const seedPlaceholder = isPlaceholderSecretValue(rawTestnetSeed);
  const seedConfigured = Boolean(rawTestnetSeed) && !seedPlaceholder && /^S[A-Z2-7]{55}$/.test(rawTestnetSeed);
  if (publicCfg.piNetworkMode === 'mainnet' && rawTestnetSeed) {
    errors.push('ISOLATION BREACH: PI_TESTNET_WALLET_PRIVATE_SEED must never be set in a Mainnet runtime.');
  }
  variables.push({
    name: 'PI_TESTNET_WALLET_PRIVATE_SEED',
    category: 'Pi Network',
    scope: 'BACKEND_SECRET',
    requiredInProduction: false,
    configured: seedConfigured,
    valid: publicCfg.piNetworkMode === 'mainnet' ? !rawTestnetSeed : !rawTestnetSeed || seedConfigured,
    status: seedPlaceholder
      ? 'PLACEHOLDER'
      : seedConfigured
        ? 'CONFIGURED'
        : rawTestnetSeed
          ? 'WARNING'
          : 'DEFAULT',
    source: seedPlaceholder ? 'placeholder' : rawTestnetSeed ? 'env' : 'default',
    note: 'Server-only Testnet App Wallet Stellar S... seed used exclusively by Node.js pi-backend for A2U signing.',
  });

  // 21-22. CORS & Frontend split API URL
  const hasExplicitCors = Boolean(env.ALLOWED_ORIGINS?.trim());
  const corsValid = config.allowedOrigins.length > 0 && !config.allowedOrigins.includes('*');
  if (config.isProduction && (!corsValid || config.allowedOrigins.every((o) => o.includes('localhost')))) {
    errors.push('ALLOWED_ORIGINS must include your production HTTPS origin(s) and must not rely solely on localhost or wildcard "*".');
  }
  variables.push({
    name: 'ALLOWED_ORIGINS',
    category: 'CORS & Frontend',
    scope: 'BACKEND_CONFIG',
    requiredInProduction: true,
    configured: hasExplicitCors,
    valid: corsValid,
    status: hasExplicitCors ? (corsValid ? 'CONFIGURED' : 'WARNING') : 'DERIVED',
    source: hasExplicitCors ? 'env' : parsedAppUrl ? 'derived-from-app-url' : 'default',
    note: `Permitted credentialed CORS origins: ${config.allowedOrigins.join(', ')}.`,
  });

  const viteApiParsed = parseValidUrlOrigin(config.viteApiBaseUrl);
  const viteApiValid = !config.viteApiBaseUrl || (Boolean(viteApiParsed) && (!config.isProduction || viteApiParsed!.protocol === 'https:'));
  if (config.viteApiBaseUrl && !viteApiValid) {
    warnings.push('VITE_API_BASE_URL should use https:// when connecting a Cloudflare static frontend to an external Node API.');
  }
  variables.push({
    name: 'VITE_API_BASE_URL',
    category: 'CORS & Frontend',
    scope: 'FRONTEND_BUILD',
    requiredInProduction: false,
    configured: Boolean(config.viteApiBaseUrl),
    valid: viteApiValid,
    status: config.viteApiBaseUrl ? (viteApiValid ? 'CONFIGURED' : 'WARNING') : 'DEFAULT',
    source: config.viteApiBaseUrl ? 'env' : 'default',
    note: 'Frontend build-time API origin when SPA is deployed on Cloudflare Workers Static Assets separately from Express API.',
  });

  let testnetA2uEligibilityEnabled = config.enableTestnetA2uEligibility;
  if (publicCfg.piNetworkMode === 'mainnet') {
    testnetA2uEligibilityEnabled = false;
  } else if (db) {
    try {
      const row = db
        .prepare("SELECT value FROM system_settings WHERE key = 'testnet_a2u_eligibility_enabled'")
        .get() as { value: string } | undefined;
      if (row) {
        testnetA2uEligibilityEnabled = row.value === 'true';
      }
    } catch {
      // fallback to env flag
    }
  }

  const mainnetCommercialReady =
    publicCfg.piNetworkMode === 'mainnet' &&
    piKeyConfigured &&
    piAppConfigured &&
    !publicCfg.custodialA2uPayoutsEnabled &&
    !testnetA2uEligibilityEnabled &&
    errors.length === 0;

  return {
    overallReady: errors.length === 0,
    version: '1.0.1',
    nodeEnv: config.nodeEnv,
    runtime: {
      architecture: 'node-express-sqlite',
      cloudflareWorkersNote:
        'Cloudflare Workers V8 isolates serve static SPA assets (dist/) cleanly via VITE_API_BASE_URL, while Express + native better-sqlite3 WAL storage and pi-backend A2U Stellar signing run on a persistent Node.js server.',
    },
    piNetwork: {
      effectiveMode: publicCfg.piNetworkMode,
      envMode: config.piNetworkMode,
      dbMode,
      piSdkSandboxMode: publicCfg.piSdkSandboxMode,
      sandboxHarnessActive: publicCfg.sandboxHarnessActive,
      appIdConfigured: piAppConfigured,
      appId: config.piAppId,
      serverApiKeyConfigured: piKeyConfigured,
      apiBaseUrl: config.piApiBaseUrl,
      testnetWalletSeedConfigured: config.piTestnetWalletSeedConfigured,
    },
    complianceGates: {
      highValuePaymentsEnabled: publicCfg.highValuePaymentsEnabled,
      custodialA2uPayoutsEnabled: publicCfg.custodialA2uPayoutsEnabled,
      testnetA2uEligibilityEnabled,
      mainnetCommercialReady,
    },
    errors,
    warnings,
    variables,
  };
}
