/// <reference types="@cloudflare/workers-types" />
import { OFFICIAL_PI_API_BASE_URL } from '../../../packages/shared/src/pi-constants.ts';
import { generateOpaqueToken, isPlaceholderSecretValue } from './crypto.ts';
import type { WorkerEnv } from './types.ts';

export type PiNetworkMode = 'testnet_sandbox' | 'testnet_live' | 'mainnet';

export interface WorkerRuntimeConfig {
  environment: 'development' | 'production' | 'test';
  isProduction: boolean;
  isPreview: boolean;
  appUrl: string;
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
  piA2uNodeServiceUrl: string;
  piA2uNodeServiceSecret: string;
  piA2uWalletPrivateSeed: string;
  enableHighValuePayments: boolean;
  highValueThresholdStroops: number;
  singleTxMaxStroops: number;
  requireManualReviewAboveStroops: number;
  viteApiBaseUrl: string;
}

export type EnvVarScope = 'WORKER_SECRET' | 'WORKER_VAR' | 'WORKER_BINDING' | 'FRONTEND_BUILD';
export type EnvVarStatus = 'CONFIGURED' | 'DERIVED' | 'DEFAULT' | 'MISSING' | 'PLACEHOLDER' | 'WARNING';

export interface EnvVarAuditItem {
  name: string;
  category:
    | 'Core'
    | 'Cloudflare Bindings'
    | 'Security'
    | 'WebAuthn'
    | 'Pi Network'
    | 'Compliance'
    | 'CORS & Frontend';
  scope: EnvVarScope;
  requiredInProduction: boolean;
  configured: boolean;
  valid: boolean;
  status: EnvVarStatus;
  source: 'env' | 'binding' | 'derived-from-app-url' | 'ephemeral-dev' | 'default' | 'placeholder' | 'missing';
  note: string;
}

export interface ConfigDiagnosticsReport {
  overallReady: boolean;
  version: string;
  nodeEnv: string;
  runtime: {
    architecture: 'cloudflare-workers-hono-d1';
    cloudflareWorkersNote: string;
    bindings: {
      d1: boolean;
      kv: boolean;
      r2: boolean;
      queue: boolean;
      assets: boolean;
    };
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
    testnetA2uExecutorConfigured: boolean;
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
  runtimeArchitecture: 'cloudflare-workers-hono-d1';
}

// Per-isolate ephemeral fallback secrets ONLY for non-production local Miniflare dev
let EPHEMERAL_DEV_SECRETS: { session: string; cookie: string; webhook: string } | null = null;
function getEphemeralSecrets() {
  if (!EPHEMERAL_DEV_SECRETS) {
    EPHEMERAL_DEV_SECRETS = {
      session: generateOpaqueToken(32),
      cookie: generateOpaqueToken(32),
      webhook: generateOpaqueToken(32),
    };
  }
  return EPHEMERAL_DEV_SECRETS;
}

function parseValidUrlOrigin(raw: unknown): { origin: string; hostname: string; protocol: string } | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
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

function parsePositiveInt(raw: unknown, fallback: number): number {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

function strVal(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

export function loadWorkerConfig(env: Partial<WorkerEnv>, requestUrl?: string): WorkerRuntimeConfig {
  const rawEnvMode = (strVal(env.ENVIRONMENT) || strVal(env.NODE_ENV) || 'production').toLowerCase();
  const environment: 'development' | 'production' | 'test' =
    rawEnvMode === 'development' ? 'development' : rawEnvMode === 'test' ? 'test' : 'production';
  const isProduction = environment === 'production';
  const isPreview = rawEnvMode === 'preview';

  const parsedAppUrl = parseValidUrlOrigin(env.APP_URL) || parseValidUrlOrigin(requestUrl);
  const appUrl = parsedAppUrl?.origin || 'https://testnet.pi-trade-connect.site';

  const eph = getEphemeralSecrets();
  const rawSession = strVal(env.SESSION_SECRET);
  const rawCookie = strVal(env.COOKIE_SECRET);
  const rawWebhook = strVal(env.WEBHOOK_SIGNING_SECRET);
  const rawCredKey = strVal(env.CREDENTIAL_ENCRYPTION_KEY);

  const sessionSecret =
    rawSession && !isPlaceholderSecretValue(rawSession) ? rawSession : eph.session;
  const cookieSecret =
    rawCookie && !isPlaceholderSecretValue(rawCookie) ? rawCookie : eph.cookie;
  const webhookSigningSecret =
    rawWebhook && !isPlaceholderSecretValue(rawWebhook) ? rawWebhook : eph.webhook;

  const explicitOrigins = strVal(env.ALLOWED_ORIGINS)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const originSet = new Set<string>(explicitOrigins);
  if (parsedAppUrl?.origin) {
    originSet.add(parsedAppUrl.origin);
  }
  if (originSet.size === 0) {
    originSet.add(appUrl);
  }

  const parsedWebAuthnOrigin = parseValidUrlOrigin(env.WEBAUTHN_ORIGIN);
  const webauthnOrigin = parsedWebAuthnOrigin?.origin || parsedAppUrl?.origin || null;

  let webauthnRpId = strVal(env.WEBAUTHN_RP_ID) || null;
  if (!webauthnRpId && webauthnOrigin) {
    try {
      webauthnRpId = new URL(webauthnOrigin).hostname;
    } catch {
      webauthnRpId = null;
    }
  }

  const rawPiKey = strVal(env.PI_API_KEY);
  const piApiKey = rawPiKey && !isPlaceholderSecretValue(rawPiKey) ? rawPiKey : '';

  const rawPiAppId = strVal(env.PI_APP_ID);
  const piAppId = rawPiAppId && !isPlaceholderSecretValue(rawPiAppId) ? rawPiAppId : '';

  const rawPiOauthClientId = strVal(env.PI_OAUTH_CLIENT_ID);
  const piOauthClientId =
    rawPiOauthClientId && !isPlaceholderSecretValue(rawPiOauthClientId) ? rawPiOauthClientId : '';

  const piApiBaseUrl = (strVal(env.PI_API_BASE_URL) || OFFICIAL_PI_API_BASE_URL).replace(/\/+$/, '');

  const hasValidSecret = (raw: string) => Boolean(raw && raw.length >= 32 && !isPlaceholderSecretValue(raw));
  const rawSecretSet = [rawSession, rawCookie, rawWebhook, rawCredKey];
  const securitySecretsReady =
    !isProduction || (rawSecretSet.every(hasValidSecret) && new Set(rawSecretSet).size === 4);

  const piNetworkMode = normalizePiNetworkMode(strVal(env.PI_NETWORK_MODE));
  const rawNodeUrl = strVal(env.PI_A2U_NODE_SERVICE_URL).replace(/\/+$/, '');
  const parsedNodeUrl = parseValidUrlOrigin(rawNodeUrl);
  const rawNodeSecret = strVal(env.PI_A2U_NODE_SERVICE_SECRET);
  const rawTestnetWalletSeed = strVal(env.PI_TESTNET_WALLET_PRIVATE_SEED);
  const piA2uWalletPrivateSeed =
    rawTestnetWalletSeed && !isPlaceholderSecretValue(rawTestnetWalletSeed) ? rawTestnetWalletSeed : '';
  const piA2uNodeServiceSecret =
    rawNodeSecret && !isPlaceholderSecretValue(rawNodeSecret) ? rawNodeSecret : '';

  return {
    environment,
    isProduction,
    isPreview: rawEnvMode === 'preview',
    appUrl,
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
    enableCustodialA2uPayouts: strVal(env.ENABLE_CUSTODIAL_A2U_PAYOUTS) === 'true',
    enableTestnetA2uEligibility: piNetworkMode !== 'mainnet' && strVal(env.ENABLE_TESTNET_A2U_ELIGIBILITY) === 'true',
    piA2uNodeServiceUrl: piNetworkMode !== 'mainnet' && parsedNodeUrl ? parsedNodeUrl.origin : '',
    piA2uNodeServiceSecret: piNetworkMode !== 'mainnet' ? piA2uNodeServiceSecret : '',
    piA2uWalletPrivateSeed: piNetworkMode !== 'mainnet' ? piA2uWalletPrivateSeed : '',
    enableHighValuePayments: strVal(env.ENABLE_HIGH_VALUE_PAYMENTS) === 'true',
    highValueThresholdStroops: parsePositiveInt(env.HIGH_VALUE_THRESHOLD_STROOPS, 10_000_000_000),
    singleTxMaxStroops: parsePositiveInt(env.SINGLE_TX_MAX_STROOPS, 50_000_000_000),
    requireManualReviewAboveStroops: parsePositiveInt(env.REQUIRE_MANUAL_REVIEW_ABOVE_STROOPS, 5_000_000_000),
    viteApiBaseUrl: strVal(env.VITE_API_BASE_URL),
  };
}

export async function resolveEffectivePiMode(
  config: WorkerRuntimeConfig,
  db?: D1Database
): Promise<{ effectiveMode: PiNetworkMode; dbMode: string | null }> {
  let dbMode: string | null = null;
  if (db) {
    try {
      const row = await db
        .prepare("SELECT value FROM system_settings WHERE key = 'pi_network_mode'")
        .first<{ value: string }>();
      if (row?.value) dbMode = row.value;
    } catch {
      // Ignore before migrations run
    }
  }
  const effectiveMode =
    config.piNetworkMode !== 'testnet_sandbox'
      ? config.piNetworkMode
      : normalizePiNetworkMode(dbMode || config.piNetworkMode);
  return { effectiveMode, dbMode };
}

export async function buildPublicClientConfig(
  config: WorkerRuntimeConfig,
  db?: D1Database,
  overridePiMode?: PiNetworkMode,
  overrideSandboxHarness?: boolean,
  env?: Partial<WorkerEnv>
): Promise<PublicClientConfig> {
  const { effectiveMode } = await resolveEffectivePiMode(config, db);
  const mode = overridePiMode || effectiveMode;

  let highValuePaymentsEnabled = config.enableHighValuePayments;
  let custodialA2uPayoutsEnabled = config.enableCustodialA2uPayouts;
  if (db) {
    try {
      const [hv, a2u] = await Promise.all([
        db.prepare("SELECT value FROM system_settings WHERE key = 'high_value_payments_enabled'").first<{ value: string }>(),
        db.prepare("SELECT value FROM system_settings WHERE key = 'custodial_a2u_payouts_enabled'").first<{ value: string }>(),
      ]);
      if (hv) highValuePaymentsEnabled = hv.value === 'true';
      if (a2u) custodialA2uPayoutsEnabled = a2u.value === 'true';
    } catch {
      // fallback to env flags
    }
  }

  const piSdkSandboxMode = mode !== 'mainnet';
  const sandboxHarnessActive =
    typeof overrideSandboxHarness === 'boolean'
      ? overrideSandboxHarness
      : mode === 'testnet_sandbox' && !config.piApiKey;

  const rawGeminiKey = strVal(env?.GEMINI_API_KEY);
  const rawAiKey = strVal(env?.AI_API_KEY);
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
    downloadsReady: Boolean(env?.STORAGE_BUCKET),
    emailDeliveryConfigured: Boolean(env?.RESEND_API_KEY?.trim() && env?.EMAIL_FROM?.trim()),
    aiProviderConfigured,
    runtimeArchitecture: 'cloudflare-workers-hono-d1',
  };
}

export async function buildConfigDiagnostics(
  config: WorkerRuntimeConfig,
  db: D1Database | undefined,
  env: Partial<WorkerEnv>,
  overridePiMode?: PiNetworkMode,
  overrideSandboxHarness?: boolean
): Promise<ConfigDiagnosticsReport> {
  const publicCfg = await buildPublicClientConfig(config, db, overridePiMode, overrideSandboxHarness, env);
  const { dbMode } = await resolveEffectivePiMode(config, db);
  const errors: string[] = [];
  const warnings: string[] = [];
  const variables: EnvVarAuditItem[] = [];

  const checkSecretVar = (
    name: string,
    rawVal: unknown,
    category: EnvVarAuditItem['category'],
    requiredInProduction: boolean,
    note: string
  ) => {
    const trimmed = strVal(rawVal);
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
      errors.push(`${name} must be configured as a Cloudflare Worker secret (at least 32 characters).`);
    } else if (!configured && !config.isProduction) {
      warnings.push(`${name} is using an ephemeral local dev secret (safe for Miniflare/dev only).`);
    }

    variables.push({
      name,
      category,
      scope: 'WORKER_SECRET',
      requiredInProduction,
      configured,
      valid,
      status,
      source,
      note,
    });
  };

  // Cloudflare Bindings Audit
  const hasDb = Boolean(env.DB);
  const hasKv = Boolean(env.KV_STORE);
  const hasR2 = Boolean(env.STORAGE_BUCKET);
  const hasQueue = Boolean(env.WEBHOOK_QUEUE);
  const hasAssets = Boolean(env.ASSETS);

  if (!hasDb) {
    errors.push('Cloudflare D1 binding "DB" is missing.');
  }
  if (!hasKv) {
    warnings.push('Optional Cloudflare KV binding "KV_STORE" is not bound; edge rate limiting & read caching use in-isolate fallback.');
  }
  if (!hasR2) {
    warnings.push('Optional Cloudflare R2 binding "STORAGE_BUCKET" is not bound; upload deliverables to R2 to serve /downloads/*.zip.');
  }

  variables.push({
    name: 'DB (D1 Database)',
    category: 'Cloudflare Bindings',
    scope: 'WORKER_BINDING',
    requiredInProduction: true,
    configured: hasDb,
    valid: hasDb,
    status: hasDb ? 'CONFIGURED' : 'MISSING',
    source: hasDb ? 'binding' : 'missing',
    note: 'Primary Cloudflare D1 relational SQL database with atomic batch transactions & stroops ledger.',
  });
  variables.push({
    name: 'KV_STORE (KV Namespace)',
    category: 'Cloudflare Bindings',
    scope: 'WORKER_BINDING',
    requiredInProduction: false,
    configured: hasKv,
    valid: true,
    status: hasKv ? 'CONFIGURED' : 'WARNING',
    source: hasKv ? 'binding' : 'missing',
    note: 'Edge rate limiter counters & public catalog/metrics cache (falls back cleanly when unbound).',
  });
  variables.push({
    name: 'STORAGE_BUCKET (R2 Bucket)',
    category: 'Cloudflare Bindings',
    scope: 'WORKER_BINDING',
    requiredInProduction: false,
    configured: hasR2,
    valid: true,
    status: hasR2 ? 'CONFIGURED' : 'WARNING',
    source: hasR2 ? 'binding' : 'missing',
    note: 'Object storage for downloadable deliverable ZIPs (/downloads/*) and KYB documents (R2 requires billing card on file).',
  });

  // Core Vars
  const parsedAppUrl = parseValidUrlOrigin(env.APP_URL);
  const appUrlIsHttps = parsedAppUrl?.protocol === 'https:';
  const appUrlValid = Boolean(parsedAppUrl) && (!config.isProduction || appUrlIsHttps);
  if (config.isProduction && !appUrlValid) {
    errors.push('APP_URL must be set to your public https:// Workers origin.');
  }
  variables.push({
    name: 'APP_URL',
    category: 'Core',
    scope: 'WORKER_VAR',
    requiredInProduction: true,
    configured: Boolean(parsedAppUrl),
    valid: appUrlValid,
    status: !parsedAppUrl ? (config.isProduction ? 'MISSING' : 'DEFAULT') : appUrlValid ? 'CONFIGURED' : 'WARNING',
    source: parsedAppUrl ? 'env' : 'default',
    note: `Canonical public HTTPS Worker origin (${config.appUrl}).`,
  });

  variables.push({
    name: 'ENVIRONMENT',
    category: 'Core',
    scope: 'WORKER_VAR',
    requiredInProduction: false,
    configured: Boolean(strVal(env.ENVIRONMENT)),
    valid: true,
    status: strVal(env.ENVIRONMENT) ? 'CONFIGURED' : 'DEFAULT',
    source: strVal(env.ENVIRONMENT) ? 'env' : 'default',
    note: `Active Worker environment mode (${config.environment}).`,
  });

  // Security Secrets
  checkSecretVar(
    'SESSION_SECRET',
    env.SESSION_SECRET,
    'Security',
    true,
    'Cryptographic HMAC secret for session-scoped CSRF tokens.'
  );
  checkSecretVar(
    'COOKIE_SECRET',
    env.COOKIE_SECRET,
    'Security',
    true,
    'Cookie signing secret (independent from SESSION_SECRET and WEBHOOK_SIGNING_SECRET).'
  );
  checkSecretVar(
    'WEBHOOK_SIGNING_SECRET',
    env.WEBHOOK_SIGNING_SECRET,
    'Security',
    true,
    'Fallback HMAC-SHA256 key for outbound merchant webhooks.'
  );
  checkSecretVar(
    'CREDENTIAL_ENCRYPTION_KEY',
    env.CREDENTIAL_ENCRYPTION_KEY,
    'Security',
    true,
    'AES-256-GCM master key for encrypting stored merchant webhook secrets in D1.'
  );

  // Detect secret reuse
  const distinctSecrets = new Map<string, string[]>();
  for (const keyName of ['SESSION_SECRET', 'COOKIE_SECRET', 'WEBHOOK_SIGNING_SECRET', 'CREDENTIAL_ENCRYPTION_KEY']) {
    const val = strVal(env[keyName]);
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

  variables.push({
    name: 'CREDENTIAL_ENCRYPTION_LEGACY_KEYS',
    category: 'Security',
    scope: 'WORKER_SECRET',
    requiredInProduction: false,
    configured: Boolean(strVal(env.CREDENTIAL_ENCRYPTION_LEGACY_KEYS)),
    valid: true,
    status: strVal(env.CREDENTIAL_ENCRYPTION_LEGACY_KEYS) ? 'CONFIGURED' : 'DEFAULT',
    source: strVal(env.CREDENTIAL_ENCRYPTION_LEGACY_KEYS) ? 'env' : 'default',
    note: 'Optional comma-separated previous keys for zero-downtime key rotation.',
  });

  // WebAuthn
  const explicitRpId = strVal(env.WEBAUTHN_RP_ID);
  const rpIdValid = Boolean(config.webauthnRpId) && (!config.isProduction || config.webauthnRpId !== 'localhost');
  if (config.isProduction && !rpIdValid) {
    errors.push('WEBAUTHN_RP_ID must match your production domain.');
  }
  variables.push({
    name: 'WEBAUTHN_RP_ID',
    category: 'WebAuthn',
    scope: 'WORKER_VAR',
    requiredInProduction: true,
    configured: Boolean(explicitRpId),
    valid: rpIdValid,
    status: explicitRpId ? (rpIdValid ? 'CONFIGURED' : 'WARNING') : config.webauthnRpId ? 'DERIVED' : 'MISSING',
    source: explicitRpId ? 'env' : config.webauthnRpId ? 'derived-from-app-url' : 'missing',
    note: `WebAuthn Relying Party domain (${config.webauthnRpId || 'unset'}).`,
  });

  const explicitWaOrigin = parseValidUrlOrigin(env.WEBAUTHN_ORIGIN);
  const waOriginValid = Boolean(config.webauthnOrigin) && (!config.isProduction || config.webauthnOrigin!.startsWith('https://'));
  if (config.isProduction && !waOriginValid) {
    errors.push('WEBAUTHN_ORIGIN must be an explicit https:// origin in production.');
  }
  variables.push({
    name: 'WEBAUTHN_ORIGIN',
    category: 'WebAuthn',
    scope: 'WORKER_VAR',
    requiredInProduction: true,
    configured: Boolean(explicitWaOrigin),
    valid: waOriginValid,
    status: explicitWaOrigin ? (waOriginValid ? 'CONFIGURED' : 'WARNING') : config.webauthnOrigin ? 'DERIVED' : 'MISSING',
    source: explicitWaOrigin ? 'env' : config.webauthnOrigin ? 'derived-from-app-url' : 'missing',
    note: `Expected biometric WebAuthn browser origin (${config.webauthnOrigin || 'unset'}).`,
  });

  // Pi Network
  const envPiModeValid = ['testnet_sandbox', 'testnet_live', 'mainnet'].includes(
    strVal(env.PI_NETWORK_MODE) || 'testnet_sandbox'
  );
  variables.push({
    name: 'PI_NETWORK_MODE',
    category: 'Pi Network',
    scope: 'WORKER_VAR',
    requiredInProduction: true,
    configured: Boolean(strVal(env.PI_NETWORK_MODE)),
    valid: envPiModeValid,
    status: strVal(env.PI_NETWORK_MODE) ? (envPiModeValid ? 'CONFIGURED' : 'WARNING') : 'DEFAULT',
    source: strVal(env.PI_NETWORK_MODE) ? 'env' : 'default',
    note: `Effective mode: ${publicCfg.piNetworkMode} (Pi SDK sandbox flag: ${String(publicCfg.piSdkSandboxMode)}).`,
  });

  const parsedPiBase = parseValidUrlOrigin(config.piApiBaseUrl);
  const piBaseValid = Boolean(parsedPiBase) && (!config.isProduction || parsedPiBase!.protocol === 'https:');
  variables.push({
    name: 'PI_API_BASE_URL',
    category: 'Pi Network',
    scope: 'WORKER_VAR',
    requiredInProduction: false,
    configured: Boolean(strVal(env.PI_API_BASE_URL)),
    valid: piBaseValid,
    status: strVal(env.PI_API_BASE_URL) ? (piBaseValid ? 'CONFIGURED' : 'WARNING') : 'DEFAULT',
    source: strVal(env.PI_API_BASE_URL) ? 'env' : 'default',
    note: `Pi Platform v2 endpoint (${config.piApiBaseUrl}).`,
  });

  const piKeyRaw = strVal(env.PI_API_KEY);
  const piKeyRequired = publicCfg.piNetworkMode !== 'testnet_sandbox' || config.piNetworkMode !== 'testnet_sandbox';
  const piKeyConfigured = Boolean(config.piApiKey);
  if (piKeyRequired && !piKeyConfigured) {
    errors.push(`PI_API_KEY Worker secret is required when PI_NETWORK_MODE="${publicCfg.piNetworkMode}".`);
  } else if (!piKeyConfigured) {
    warnings.push('PI_API_KEY Worker secret is not set; live Pi Testnet API verification is inactive (sandbox harness only).');
  }
  variables.push({
    name: 'PI_API_KEY',
    category: 'Pi Network',
    scope: 'WORKER_SECRET',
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
    source: isPlaceholderSecretValue(piKeyRaw) ? 'placeholder' : piKeyConfigured ? 'env' : 'missing',
    note: 'Server-only Pi Developer Portal Server API key stored via wrangler secret put PI_API_KEY.',
  });

  const piAppIdRaw = strVal(env.PI_APP_ID);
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
    scope: 'WORKER_VAR',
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
    note: 'Public Pi Developer Portal App ID/Slug served via GET /api/v1/config/public.',
  });

  const piOauthRaw = strVal(env.PI_OAUTH_CLIENT_ID);
  const piOauthConfigured = Boolean(config.piOauthClientId);
  if (!piOauthConfigured) {
    warnings.push(
      'PI_OAUTH_CLIENT_ID Worker secret is not set; browser "Sign in with Pi" OAuth 2.0 redirect is inactive unless sandbox mode is used.'
    );
  }
  variables.push({
    name: 'PI_OAUTH_CLIENT_ID',
    category: 'Pi Network',
    scope: 'WORKER_SECRET',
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

  // Compliance
  const complianceVars: Array<{ name: string; val: unknown; note: string }> = [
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
  ];
  for (const cv of complianceVars) {
    const s = strVal(cv.val);
    variables.push({
      name: cv.name,
      category: 'Compliance',
      scope: 'WORKER_VAR',
      requiredInProduction: false,
      configured: Boolean(s),
      valid: true,
      status: s ? 'CONFIGURED' : 'DEFAULT',
      source: s ? 'env' : 'default',
      note: cv.note,
    });
  }

  // CORS
  const hasExplicitCors = Boolean(strVal(env.ALLOWED_ORIGINS));
  const corsValid = config.allowedOrigins.length > 0 && !config.allowedOrigins.includes('*');
  if (config.isProduction && (!corsValid || config.allowedOrigins.every((o) => o.includes('localhost')))) {
    errors.push('ALLOWED_ORIGINS must include your public https:// Cloudflare Workers origin.');
  }
  variables.push({
    name: 'ALLOWED_ORIGINS',
    category: 'CORS & Frontend',
    scope: 'WORKER_VAR',
    requiredInProduction: true,
    configured: hasExplicitCors,
    valid: corsValid,
    status: hasExplicitCors ? (corsValid ? 'CONFIGURED' : 'WARNING') : 'DERIVED',
    source: hasExplicitCors ? 'env' : parsedAppUrl ? 'derived-from-app-url' : 'default',
    note: `Permitted credentialed CORS origins: ${config.allowedOrigins.join(', ')}.`,
  });

  let testnetA2uEligibilityEnabled = config.enableTestnetA2uEligibility;
  if (publicCfg.piNetworkMode === 'mainnet') {
    testnetA2uEligibilityEnabled = false;
  } else if (db) {
    try {
      const row = await db
        .prepare("SELECT value FROM system_settings WHERE key = 'testnet_a2u_eligibility_enabled'")
        .first<{ value: string }>();
      if (row) {
        testnetA2uEligibilityEnabled = row.value === 'true';
      }
    } catch {
      // fallback to env flag
    }
  }

  const testnetA2uExecutorConfigured = Boolean(
    (publicCfg.piNetworkMode === 'testnet_live' && config.piApiKey && config.piA2uWalletPrivateSeed) ||
      (config.piA2uNodeServiceUrl && config.piA2uNodeServiceSecret)
  );
  if (
    publicCfg.piNetworkMode === 'mainnet' &&
    (strVal(env.PI_A2U_NODE_SERVICE_URL) || strVal(env.PI_A2U_NODE_SERVICE_SECRET) || strVal(env.PI_TESTNET_WALLET_PRIVATE_SEED))
  ) {
    errors.push('ISOLATION BREACH: Testnet A2U executor settings and wallet seed must never be set in Mainnet.');
  }
  checkSecretVar(
    'PI_TESTNET_WALLET_PRIVATE_SEED',
    env.PI_TESTNET_WALLET_PRIVATE_SEED,
    'Pi Network',
    false,
    'Testnet-only Stellar signing seed. Never configure this secret in the Mainnet Worker.'
  );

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
    nodeEnv: config.environment,
    runtime: {
      architecture: 'cloudflare-workers-hono-d1',
      cloudflareWorkersNote:
        'Full-stack Cloudflare Workers deployment: Hono TypeScript API + Cloudflare D1 SQLite database + Static Assets SPA + KV edge cache/rate-limiting + R2 object storage + Cron maintenance triggers.',
      bindings: {
        d1: hasDb,
        kv: hasKv,
        r2: hasR2,
        queue: hasQueue,
        assets: hasAssets,
      },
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
      testnetA2uExecutorConfigured,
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
