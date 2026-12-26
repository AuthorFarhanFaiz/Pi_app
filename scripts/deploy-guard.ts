import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { parse as parseToml } from 'smol-toml';

export const TESTNET_WORKER_NAME = 'pi-app';
export const MAINNET_WORKER_NAME = 'pi-app-mainnet';
export const TESTNET_D1_DATABASE_NAME = 'pi-trade-connect-db';
export const TESTNET_D1_DATABASE_ID = '58608f7e-4d97-40e6-89cc-cc107160110f';
export const PREVIEW_D1_DATABASE_NAME = 'pi-app-preview-db';
export const PREVIEW_D1_DATABASE_ID = '74baa04d-21a6-4db7-a585-1e2af1d3f341';
export const MAINNET_D1_DATABASE_NAME = 'pi-trade-connect-mainnet-db';
export const MAINNET_D1_DATABASE_ID = '2749bf2c-6be3-4ea4-af22-2e03832bc0cc';
export const TESTNET_PI_APP_ID = 'trade-connect-pi-bcay';
export const EXPECTED_D1_MIGRATIONS_DIR = 'database/d1/migrations';

export interface DeployGuardResult {
  valid: boolean;
  target: 'testnet' | 'mainnet' | 'migrate-mainnet';
  errors: string[];
  extracted: Record<string, string>;
}

export interface MigrationInventoryResult {
  valid: boolean;
  migrationsDir: string;
  files: string[];
  numbers: number[];
  errors: string[];
}

export interface ParsedGuardCliArgs {
  valid: boolean;
  target?: 'testnet' | 'mainnet' | 'migrate-mainnet';
  checkOnly: boolean;
  isLocal: boolean;
  isRemote: boolean;
  errors: string[];
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MIGRATION_FILENAME_REGEX = /^(\d{4,})_([A-Za-z0-9][A-Za-z0-9_.-]*)\.sql$/;

const DISALLOWED_OVERRIDE_ENV_VARS = [
  'WRANGLER_CONFIG',
  'WRANGLER_ENV',
  'WRANGLER_ENVIRONMENT',
  'CLOUDFLARE_D1_DATABASE_ID',
  'CLOUDFLARE_D1_DATABASE_NAME',
  'D1_DATABASE_ID',
  'D1_DATABASE_NAME',
  'CLOUDFLARE_WORKER_NAME',
  'WRANGLER_VARS',
];

const TESTNET_ONLY_IDENTIFIERS = [
  TESTNET_D1_DATABASE_ID,
  PREVIEW_D1_DATABASE_ID,
  TESTNET_D1_DATABASE_NAME,
  PREVIEW_D1_DATABASE_NAME,
  'testnet.pi-trade-connect.site',
  'pi-app.farhanfaiz-author',
];

const MAINNET_ONLY_IDENTIFIERS = [
  MAINNET_WORKER_NAME,
  MAINNET_D1_DATABASE_NAME,
  MAINNET_D1_DATABASE_ID,
  'https://pi-trade-connect.site',
];

export function isPlaceholderValue(val: unknown): boolean {
  if (typeof val !== 'string') return true;
  const trimmed = val.trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  return (
    (trimmed.startsWith('<') && trimmed.endsWith('>')) ||
    trimmed.includes('<') ||
    trimmed.includes('>') ||
    lower.startsWith('replace-with-') ||
    lower.startsWith('change-me') ||
    lower.startsWith('your-') ||
    lower === 'changeme' ||
    lower === 'placeholder' ||
    lower === 'secret' ||
    /PROVISION_SEPARATE|MAINNET_PI_DEVELOPER_PORTAL|REPLACE_WITH|CHANGEME|DUMMY|EXAMPLE/i.test(trimmed)
  );
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function collectAllStrings(node: unknown, pathPrefix = 'root', out: Array<{ path: string; value: string }> = []): Array<{ path: string; value: string }> {
  if (typeof node === 'string') {
    out.push({ path: pathPrefix, value: node });
    return out;
  }
  if (Array.isArray(node)) {
    node.forEach((item, idx) => collectAllStrings(item, `${pathPrefix}[${idx}]`, out));
    return out;
  }
  if (isPlainObject(node)) {
    for (const [k, v] of Object.entries(node)) {
      collectAllStrings(v, `${pathPrefix}.${k}`, out);
    }
  }
  return out;
}

function parseTomlDocument(tomlText: string): { parsed: Record<string, unknown> | null; error?: string } {
  if (typeof tomlText !== 'string' || !tomlText.trim()) {
    return { parsed: null, error: 'Wrangler TOML configuration is empty.' };
  }
  try {
    const parsed = parseToml(tomlText);
    if (!isPlainObject(parsed)) {
      return { parsed: null, error: 'Parsed Wrangler TOML root must be a table object.' };
    }
    return { parsed };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { parsed: null, error: `Malformed Wrangler TOML or duplicate section/key: ${msg}` };
  }
}

export function checkDisallowedEnvOverrides(
  target: 'testnet' | 'mainnet' | 'migrate-mainnet',
  env: Record<string, string | undefined> = process.env
): string[] {
  const errors: string[] = [];
  for (const key of DISALLOWED_OVERRIDE_ENV_VARS) {
    const val = env[key]?.trim();
    if (val) {
      errors.push(`ENV OVERRIDE BLOCKED: "${key}" cannot be set when running ${target} guard.`);
    }
  }
  if (target === 'mainnet' || target === 'migrate-mainnet') {
    const overrideMode = env.PI_NETWORK_MODE?.trim();
    if (overrideMode && overrideMode !== 'mainnet') {
      errors.push(`ENV OVERRIDE BLOCKED: PI_NETWORK_MODE="${overrideMode}" conflicts with Mainnet isolation.`);
    }
  }
  return errors;
}

function validateCloudflareCredentialsEnv(env: Record<string, string | undefined>): string[] {
  const errors: string[] = [];
  const token = env.CLOUDFLARE_API_TOKEN?.trim() || '';
  const accountId = env.CLOUDFLARE_ACCOUNT_ID?.trim() || '';

  if (!token || isPlaceholderValue(token) || token.length < 16 || /\s/.test(token)) {
    errors.push('Missing or invalid CLOUDFLARE_API_TOKEN for live Mainnet operation.');
  }
  if (!accountId || isPlaceholderValue(accountId) || accountId.length < 16 || /\s/.test(accountId)) {
    errors.push('Missing or invalid CLOUDFLARE_ACCOUNT_ID for live Mainnet operation.');
  }
  return errors;
}

export function inspectVersionedD1Migrations(rootDir = process.cwd()): MigrationInventoryResult {
  const absDir = path.resolve(rootDir, EXPECTED_D1_MIGRATIONS_DIR);
  const errors: string[] = [];
  if (!fs.existsSync(absDir)) {
    return {
      valid: false,
      migrationsDir: EXPECTED_D1_MIGRATIONS_DIR,
      files: [],
      numbers: [],
      errors: [`Missing D1 migrations directory "${EXPECTED_D1_MIGRATIONS_DIR}".`],
    };
  }

  const sqlFiles = fs.readdirSync(absDir).filter((f) => f.endsWith('.sql'));
  if (sqlFiles.length < 15) {
    errors.push(`Expected at least 15 versioned SQL migrations (0001..0015), found ${sqlFiles.length}.`);
  }

  const entries: Array<{ file: string; num: number }> = [];
  const seenNumbers = new Map<number, string>();

  for (const file of sqlFiles) {
    const match = file.match(MIGRATION_FILENAME_REGEX);
    if (!match) {
      errors.push(
        `Invalid migration filename "${file}": must match 4+ digit numeric prefix format "<NNNN>_<name>.sql".`
      );
      continue;
    }
    const num = Number.parseInt(match[1], 10);
    if (!Number.isSafeInteger(num) || num <= 0) {
      errors.push(`Invalid migration sequence number in "${file}".`);
      continue;
    }
    const previousFile = seenNumbers.get(num);
    if (previousFile) {
      errors.push(`Duplicate migration number ${num}: "${previousFile}" and "${file}".`);
      continue;
    }
    seenNumbers.set(num, file);

    const content = fs.readFileSync(path.join(absDir, file), 'utf8');
    if (!content.trim()) {
      errors.push(`Migration file "${file}" is empty.`);
    }
    if (/^(<<<<<<<|=======|>>>>>>>)/m.test(content)) {
      errors.push(`Migration file "${file}" contains unresolved merge conflict markers.`);
    }

    entries.push({ file, num });
  }

  entries.sort((a, b) => a.num - b.num);

  if (entries.length > 0 && entries[0].num !== 1) {
    errors.push(`Migration sequence must start at 0001, found "${entries[0].file}".`);
  }

  for (let i = 1; i < entries.length; i++) {
    const prev = entries[i - 1];
    const curr = entries[i];
    if (curr.num !== prev.num + 1) {
      errors.push(
        `Missing migration number between "${prev.file}" (${prev.num}) and "${curr.file}" (${curr.num}).`
      );
    }
  }

  return {
    valid: errors.length === 0,
    migrationsDir: EXPECTED_D1_MIGRATIONS_DIR,
    files: entries.map((e) => e.file),
    numbers: entries.map((e) => e.num),
    errors,
  };
}

export function validateTestnetWranglerConfig(tomlText: string): DeployGuardResult {
  const { parsed, error } = parseTomlDocument(tomlText);
  if (!parsed) {
    return {
      valid: false,
      target: 'testnet',
      errors: [error || 'Invalid Testnet TOML configuration.'],
      extracted: {},
    };
  }

  const errors: string[] = [];
  const name = typeof parsed.name === 'string' ? parsed.name : '';
  const vars = isPlainObject(parsed.vars) ? parsed.vars : {};
  const assets = isPlainObject(parsed.assets) ? parsed.assets : {};
  const d1List = Array.isArray(parsed.d1_databases) ? parsed.d1_databases : [];
  const primaryD1 = d1List.length === 1 && isPlainObject(d1List[0]) ? d1List[0] : {};

  if (name !== TESTNET_WORKER_NAME) {
    errors.push(`Expected Testnet Worker name "${TESTNET_WORKER_NAME}", found "${name || '(missing)'}".`);
  }
  if (d1List.length !== 1 || !isPlainObject(d1List[0])) {
    errors.push(`Testnet config must define exactly 1 [[d1_databases]] binding, found ${d1List.length}.`);
  } else {
    if (primaryD1.binding !== 'DB') {
      errors.push(`Expected Testnet D1 binding "DB", found "${String(primaryD1.binding || '(missing)')}".`);
    }
    if (primaryD1.database_name !== TESTNET_D1_DATABASE_NAME) {
      errors.push(
        `Expected Testnet D1 database_name "${TESTNET_D1_DATABASE_NAME}", found "${String(primaryD1.database_name || '(missing)')}".`
      );
    }
    if (primaryD1.database_id !== TESTNET_D1_DATABASE_ID) {
      errors.push(
        `Expected Testnet D1 database_id "${TESTNET_D1_DATABASE_ID}", found "${String(primaryD1.database_id || '(missing)')}".`
      );
    }
    if (primaryD1.preview_database_id !== PREVIEW_D1_DATABASE_ID) {
      errors.push(
        `Expected Testnet preview_database_id "${PREVIEW_D1_DATABASE_ID}", found "${String(primaryD1.preview_database_id || '(missing)')}".`
      );
    }
  }

  if (vars.PI_NETWORK_MODE !== 'testnet_live') {
    errors.push(`Testnet wrangler.toml must set PI_NETWORK_MODE="testnet_live", found "${String(vars.PI_NETWORK_MODE || '')}".`);
  }
  if (vars.APP_URL !== 'https://testnet.pi-trade-connect.site') {
    errors.push(`Testnet APP_URL must be "https://testnet.pi-trade-connect.site", found "${String(vars.APP_URL || '')}".`);
  }
  if (vars.WEBAUTHN_RP_ID !== 'testnet.pi-trade-connect.site') {
    errors.push(
      `Testnet WEBAUTHN_RP_ID must be "testnet.pi-trade-connect.site", found "${String(vars.WEBAUTHN_RP_ID || '')}".`
    );
  }
  if (vars.WEBAUTHN_ORIGIN !== 'https://testnet.pi-trade-connect.site') {
    errors.push(
      `Testnet WEBAUTHN_ORIGIN must be "https://testnet.pi-trade-connect.site", found "${String(vars.WEBAUTHN_ORIGIN || '')}".`
    );
  }
  if (vars.ENABLE_CUSTODIAL_A2U_PAYOUTS !== 'false') {
    errors.push('Testnet ENABLE_CUSTODIAL_A2U_PAYOUTS must remain "false".');
  }
  if (vars.ENABLE_HIGH_VALUE_PAYMENTS !== 'false') {
    errors.push('Testnet ENABLE_HIGH_VALUE_PAYMENTS must remain "false".');
  }

  const runWorkerFirst = Array.isArray(assets.run_worker_first) ? assets.run_worker_first : [];
  if (!runWorkerFirst.includes('/validation-key.txt')) {
    errors.push('Testnet [assets] run_worker_first must include "/validation-key.txt".');
  }

  for (const item of collectAllStrings(parsed)) {
    for (const marker of MAINNET_ONLY_IDENTIFIERS) {
      if (item.value.includes(marker)) {
        errors.push(`Testnet wrangler.toml must never reference Mainnet value "${marker}" (at ${item.path}).`);
      }
    }
  }

  return {
    valid: errors.length === 0,
    target: 'testnet',
    errors,
    extracted: {
      name,
      PI_NETWORK_MODE: String(vars.PI_NETWORK_MODE || ''),
      APP_URL: String(vars.APP_URL || ''),
      WEBAUTHN_RP_ID: String(vars.WEBAUTHN_RP_ID || ''),
      WEBAUTHN_ORIGIN: String(vars.WEBAUTHN_ORIGIN || ''),
      ENABLE_CUSTODIAL_A2U_PAYOUTS: String(vars.ENABLE_CUSTODIAL_A2U_PAYOUTS || ''),
      ENABLE_HIGH_VALUE_PAYMENTS: String(vars.ENABLE_HIGH_VALUE_PAYMENTS || ''),
      database_name: String(primaryD1.database_name || ''),
      database_id: String(primaryD1.database_id || ''),
      preview_database_id: String(primaryD1.preview_database_id || ''),
      migrations_dir: String(primaryD1.migrations_dir || ''),
    },
  };
}

export function validateMainnetWranglerConfig(
  tomlText: string,
  options?: {
    dryRun?: boolean;
    approvedEnv?: string;
    secretsProvisionedEnv?: string;
    env?: Record<string, string | undefined>;
  }
): DeployGuardResult {
  const dryRun = options?.dryRun ?? false;
  const runtimeEnv = options?.env ?? {};
  const approvedEnv = options?.approvedEnv ?? runtimeEnv.MAINNET_DEPLOY_APPROVED ?? '';
  const secretsProvisionedEnv =
    options?.secretsProvisionedEnv ?? runtimeEnv.MAINNET_WORKER_SECRETS_PROVISIONED ?? '';

  const { parsed, error } = parseTomlDocument(tomlText);
  if (!parsed) {
    return {
      valid: false,
      target: 'mainnet',
      errors: [error || 'Invalid Mainnet TOML configuration.'],
      extracted: {},
    };
  }

  const errors: string[] = [];
  const name = typeof parsed.name === 'string' ? parsed.name : '';
  const mainEntry = typeof parsed.main === 'string' ? parsed.main : '';
  const vars = isPlainObject(parsed.vars) ? parsed.vars : {};
  const assets = isPlainObject(parsed.assets) ? parsed.assets : {};
  const d1List = Array.isArray(parsed.d1_databases) ? parsed.d1_databases : [];
  const primaryD1 = d1List.length === 1 && isPlainObject(d1List[0]) ? d1List[0] : {};

  if (!dryRun) {
    errors.push(...checkDisallowedEnvOverrides('mainnet', runtimeEnv));
  }

  if (name !== MAINNET_WORKER_NAME) {
    errors.push(`Mainnet config must target Worker "${MAINNET_WORKER_NAME}", found "${name || '(missing)'}".`);
  }
  if (parsed.keep_vars !== true) {
    errors.push('Mainnet config must set keep_vars = true to preserve dashboard-managed Mainnet OAuth configuration during deploy.');
  }
  if (mainEntry !== 'apps/worker/src/index.ts') {
    errors.push(`Mainnet main entry must be "apps/worker/src/index.ts", found "${mainEntry || '(missing)'}".`);
  }
  if ('previews' in parsed) {
    errors.push('ISOLATION BREACH: Mainnet config must not contain [previews] overrides.');
  }
  if ('env' in parsed) {
    errors.push('ISOLATION BREACH: Mainnet config must not contain [env.*] sub-environment overrides.');
  }

  if (d1List.length !== 1 || !isPlainObject(d1List[0])) {
    errors.push(
      `ISOLATION BREACH: Mainnet config must define exactly 1 [[d1_databases]] binding, found ${d1List.length}.`
    );
  } else {
    if (primaryD1.binding !== 'DB') {
      errors.push(`Mainnet D1 binding must be "DB", found "${String(primaryD1.binding || '(missing)')}".`);
    }
    if (primaryD1.database_name !== MAINNET_D1_DATABASE_NAME) {
      errors.push(
        `Mainnet D1 database_name must be "${MAINNET_D1_DATABASE_NAME}", found "${String(primaryD1.database_name || '(missing)')}".`
      );
    }
    const dbId = typeof primaryD1.database_id === 'string' ? primaryD1.database_id : '';
    if (isPlaceholderValue(dbId) || !UUID_REGEX.test(dbId)) {
      errors.push(`Mainnet D1 database_id must be a provisioned non-placeholder UUID (found "${dbId}").`);
    } else if (dbId !== MAINNET_D1_DATABASE_ID) {
      errors.push(`Mainnet D1 database_id mismatch: expected "${MAINNET_D1_DATABASE_ID}", found "${dbId}".`);
    }
    if (primaryD1.migrations_dir !== EXPECTED_D1_MIGRATIONS_DIR) {
      errors.push(
        `Mainnet D1 migrations_dir must be "${EXPECTED_D1_MIGRATIONS_DIR}", found "${String(primaryD1.migrations_dir || '(missing)')}".`
      );
    }
    if ('preview_database_id' in primaryD1) {
      errors.push('ISOLATION BREACH: Mainnet D1 binding must not define preview_database_id.');
    }
  }

  if (vars.ENVIRONMENT !== 'production') {
    errors.push(`Mainnet ENVIRONMENT must be "production", found "${String(vars.ENVIRONMENT || '')}".`);
  }
  if (vars.PI_NETWORK_MODE !== 'mainnet') {
    errors.push(`Mainnet config must set PI_NETWORK_MODE="mainnet", found "${String(vars.PI_NETWORK_MODE || '')}".`);
  }
  if (vars.APP_URL !== 'https://pi-trade-connect.site') {
    errors.push(`Mainnet APP_URL must be "https://pi-trade-connect.site", found "${String(vars.APP_URL || '')}".`);
  }
  if (vars.WEBAUTHN_RP_ID !== 'pi-trade-connect.site') {
    errors.push(`Mainnet WEBAUTHN_RP_ID must be "pi-trade-connect.site", found "${String(vars.WEBAUTHN_RP_ID || '')}".`);
  }
  if (vars.WEBAUTHN_ORIGIN !== 'https://pi-trade-connect.site') {
    errors.push(
      `Mainnet WEBAUTHN_ORIGIN must be "https://pi-trade-connect.site", found "${String(vars.WEBAUTHN_ORIGIN || '')}".`
    );
  }
  if (vars.PI_API_BASE_URL !== 'https://api.minepi.com/v2') {
    errors.push(
      `Mainnet PI_API_BASE_URL must be "https://api.minepi.com/v2", found "${String(vars.PI_API_BASE_URL || '')}".`
    );
  }

  const rawOrigins = typeof vars.ALLOWED_ORIGINS === 'string' ? vars.ALLOWED_ORIGINS : '';
  const origins = rawOrigins
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!origins.includes('https://pi-trade-connect.site')) {
    errors.push('Mainnet ALLOWED_ORIGINS must include "https://pi-trade-connect.site".');
  }
  if (origins.includes('*')) {
    errors.push('Mainnet ALLOWED_ORIGINS must never contain wildcard "*".');
  }

  if (vars.ENABLE_CUSTODIAL_A2U_PAYOUTS !== 'false') {
    errors.push('Mainnet ENABLE_CUSTODIAL_A2U_PAYOUTS must remain "false" until Pi Business KYB sign-off.');
  }
  if (vars.ENABLE_HIGH_VALUE_PAYMENTS !== 'false') {
    errors.push('Mainnet ENABLE_HIGH_VALUE_PAYMENTS must remain "false" until risk sign-off.');
  }
  if ('ENABLE_TESTNET_A2U_ELIGIBILITY' in vars && vars.ENABLE_TESTNET_A2U_ELIGIBILITY !== 'false') {
    errors.push('ISOLATION BREACH: Mainnet config must never enable ENABLE_TESTNET_A2U_ELIGIBILITY.');
  }
  for (const forbiddenA2uKey of [
    'PI_TESTNET_WALLET_PRIVATE_SEED',
    'PI_A2U_NODE_SERVICE_URL',
    'PI_A2U_NODE_SERVICE_SECRET',
  ]) {
    if (forbiddenA2uKey in vars || forbiddenA2uKey in parsed) {
      errors.push(`ISOLATION BREACH: Mainnet config must never declare Testnet A2U variable "${forbiddenA2uKey}".`);
    }
  }

  const runWorkerFirst = Array.isArray(assets.run_worker_first) ? assets.run_worker_first : [];
  if (!runWorkerFirst.includes('/validation-key.txt')) {
    errors.push('Mainnet [assets] run_worker_first must include "/validation-key.txt".');
  }

  for (const item of collectAllStrings(parsed)) {
    for (const marker of TESTNET_ONLY_IDENTIFIERS) {
      if (item.value.includes(marker)) {
        errors.push(`ISOLATION BREACH: Mainnet config references Testnet/Preview value "${marker}" (at ${item.path}).`);
      }
    }
    if (item.value === TESTNET_WORKER_NAME || item.value === TESTNET_PI_APP_ID) {
      errors.push(`ISOLATION BREACH: Mainnet config references Testnet identifier "${item.value}" (at ${item.path}).`);
    }
  }

  if (!dryRun) {
    if (approvedEnv !== 'true') {
      errors.push('Live Mainnet deploy blocked: MAINNET_DEPLOY_APPROVED="true" is required for manual founder approval.');
    }
    if (secretsProvisionedEnv !== 'true') {
      errors.push(
        'Live Mainnet deploy blocked: MAINNET_WORKER_SECRETS_PROVISIONED="true" is required to verify independent Mainnet Worker secrets.'
      );
    }
    errors.push(...validateCloudflareCredentialsEnv(runtimeEnv));

    const piAppId = typeof vars.PI_APP_ID === 'string' ? vars.PI_APP_ID.trim() : '';
    if (isPlaceholderValue(piAppId) || piAppId === TESTNET_PI_APP_ID) {
      errors.push(`Mainnet PI_APP_ID must be a real Mainnet Pi Developer Portal App ID before live deploy (found "${piAppId}").`);
    }
  }

  return {
    valid: errors.length === 0,
    target: 'mainnet',
    errors,
    extracted: {
      name,
      PI_NETWORK_MODE: String(vars.PI_NETWORK_MODE || ''),
      APP_URL: String(vars.APP_URL || ''),
      ALLOWED_ORIGINS: rawOrigins,
      WEBAUTHN_RP_ID: String(vars.WEBAUTHN_RP_ID || ''),
      WEBAUTHN_ORIGIN: String(vars.WEBAUTHN_ORIGIN || ''),
      PI_APP_ID: String(vars.PI_APP_ID || ''),
      ENABLE_CUSTODIAL_A2U_PAYOUTS: String(vars.ENABLE_CUSTODIAL_A2U_PAYOUTS || ''),
      ENABLE_HIGH_VALUE_PAYMENTS: String(vars.ENABLE_HIGH_VALUE_PAYMENTS || ''),
      database_name: String(primaryD1.database_name || ''),
      database_id: String(primaryD1.database_id || ''),
      migrations_dir: String(primaryD1.migrations_dir || ''),
    },
  };
}

export function validateMainnetMigrationGuard(params: {
  tomlText: string;
  configFile?: string;
  databaseName?: string;
  isPreview?: boolean;
  isRemote?: boolean;
  approvedEnv?: string;
  readinessVerifiedEnv?: string;
  env?: Record<string, string | undefined>;
  cliArgs?: string[];
  rootDir?: string;
}): DeployGuardResult {
  const configFile = params.configFile ?? 'wrangler.mainnet.toml';
  const databaseName = params.databaseName ?? MAINNET_D1_DATABASE_NAME;
  const runtimeEnv = params.env ?? {};
  const approvedEnv = params.approvedEnv ?? runtimeEnv.MAINNET_MIGRATE_APPROVED ?? '';
  const readinessVerifiedEnv = params.readinessVerifiedEnv ?? runtimeEnv.MAINNET_READINESS_VERIFIED ?? '';
  const errors: string[] = [];

  if (params.cliArgs) {
    const cliCheck = parseGuardCliArgs(['migrate-mainnet', ...params.cliArgs]);
    if (!cliCheck.valid) {
      errors.push(...cliCheck.errors);
    }
  }

  errors.push(...checkDisallowedEnvOverrides('migrate-mainnet', runtimeEnv));

  if (configFile !== 'wrangler.mainnet.toml') {
    errors.push(`Mainnet migrations must use "wrangler.mainnet.toml", rejected "${configFile}".`);
  }
  if (databaseName !== MAINNET_D1_DATABASE_NAME) {
    errors.push(
      `ISOLATION BREACH: Mainnet migrations must target "${MAINNET_D1_DATABASE_NAME}", rejected "${databaseName}".`
    );
  }
  if (params.isPreview) {
    errors.push('ISOLATION BREACH: Mainnet migrations can never use the --preview D1 target.');
  }

  const configResult = validateMainnetWranglerConfig(params.tomlText, { dryRun: true, env: runtimeEnv });
  errors.push(...configResult.errors);

  const inventory = inspectVersionedD1Migrations(params.rootDir);
  errors.push(...inventory.errors);

  if (params.isRemote) {
    if (approvedEnv !== 'true') {
      errors.push(
        'Remote Mainnet migration blocked: MAINNET_MIGRATE_APPROVED="true" is required for explicit operator approval.'
      );
    }
    if (readinessVerifiedEnv !== 'true') {
      errors.push(
        'Remote Mainnet migration blocked: MAINNET_READINESS_VERIFIED="true" is required as a separately verified readiness condition.'
      );
    }
    errors.push(...validateCloudflareCredentialsEnv(runtimeEnv));
  }

  return {
    valid: errors.length === 0,
    target: 'migrate-mainnet',
    errors,
    extracted: {
      ...configResult.extracted,
      migrationCount: String(inventory.files.length),
    },
  };
}

export function parseGuardCliArgs(argv: string[]): ParsedGuardCliArgs {
  const errors: string[] = [];
  if (argv.length === 0) {
    return {
      valid: false,
      checkOnly: false,
      isLocal: false,
      isRemote: false,
      errors: ['Missing guard target. Expected <testnet|mainnet|migrate-mainnet>.'],
    };
  }

  const target = argv[0];
  const flags = argv.slice(1);

  if (target !== 'testnet' && target !== 'mainnet' && target !== 'migrate-mainnet') {
    return {
      valid: false,
      checkOnly: false,
      isLocal: false,
      isRemote: false,
      errors: [`Unsupported guard target "${target}". Expected <testnet|mainnet|migrate-mainnet>.`],
    };
  }

  if (target === 'migrate-mainnet') {
    const allowedFlags = new Set(['--check-only', '--local', '--remote']);
    for (const f of flags) {
      if (!allowedFlags.has(f)) {
        errors.push(`CLI REDIRECT BLOCKED: Disallowed argument "${f}" for migrate-mainnet.`);
      }
    }
    const checkOnly = flags.includes('--check-only');
    const isLocal = flags.includes('--local');
    const isRemote = flags.includes('--remote');
    const modeCount = Number(checkOnly) + Number(isLocal) + Number(isRemote);
    if (modeCount !== 1) {
      errors.push('migrate-mainnet requires exactly one mode flag: --check-only, --local, or --remote.');
    }
    return { valid: errors.length === 0, target, checkOnly, isLocal, isRemote, errors };
  }

  const allowedDeployFlags = new Set(['--check-only', '--dry-run']);
  for (const f of flags) {
    if (!allowedDeployFlags.has(f)) {
      errors.push(`CLI REDIRECT BLOCKED: Disallowed argument "${f}" for ${target}.`);
    }
  }
  const checkOnly = flags.includes('--check-only') || flags.includes('--dry-run');
  return { valid: errors.length === 0, target, checkOnly, isLocal: false, isRemote: false, errors };
}

function runCli(): void {
  const parsedArgs = parseGuardCliArgs(process.argv.slice(2));
  if (!parsedArgs.valid || !parsedArgs.target) {
    console.error(`SECURITY GUARD FAILED:\n- ${parsedArgs.errors.join('\n- ')}`);
    process.exit(1);
  }

  const target = parsedArgs.target as 'testnet' | 'mainnet' | 'migrate-mainnet';
  const envErrors = checkDisallowedEnvOverrides(target, process.env);
  if (envErrors.length > 0) {
    console.error(`SECURITY GUARD FAILED:\n- ${envErrors.join('\n- ')}`);
    process.exit(1);
  }

  if (target === 'migrate-mainnet') {
    const configPath = path.resolve(process.cwd(), 'wrangler.mainnet.toml');
    if (!fs.existsSync(configPath)) {
      console.error('MIGRATION GUARD FAILED: Missing wrangler.mainnet.toml');
      process.exit(1);
    }

    const tomlText = fs.readFileSync(configPath, 'utf8');
    const result = validateMainnetMigrationGuard({
      tomlText,
      configFile: 'wrangler.mainnet.toml',
      databaseName: MAINNET_D1_DATABASE_NAME,
      isPreview: false,
      isRemote: parsedArgs.isRemote,
      env: process.env,
    });

    if (!result.valid) {
      console.error(`MAINNET MIGRATION GUARD FAILED:\n- ${result.errors.join('\n- ')}`);
      process.exit(1);
    }

    console.log(
      `MAINNET MIGRATION GUARD PASSED: db="${result.extracted.database_name}" (${result.extracted.database_id}), migrations_dir="${result.extracted.migrations_dir}", files=${result.extracted.migrationCount}.`
    );

    if (parsedArgs.checkOnly || (!parsedArgs.isLocal && !parsedArgs.isRemote)) {
      return;
    }

    const modeFlag = parsedArgs.isRemote ? '--remote' : '--local';
    const migrateArgs = [
      'wrangler',
      'd1',
      'migrations',
      'apply',
      MAINNET_D1_DATABASE_NAME,
      modeFlag,
      '--config',
      'wrangler.mainnet.toml',
    ];
    const res = spawnSync('npx', migrateArgs, {
      stdio: 'inherit',
      env: process.env,
    });
    process.exit(res.status ?? 1);
  }

  const configFile = target === 'testnet' ? 'wrangler.toml' : 'wrangler.mainnet.toml';
  const configPath = path.resolve(process.cwd(), configFile);
  if (!fs.existsSync(configPath)) {
    console.error(`DEPLOY GUARD FAILED: Missing ${configFile}`);
    process.exit(1);
  }

  const tomlText = fs.readFileSync(configPath, 'utf8');
  const result =
    target === 'testnet'
      ? validateTestnetWranglerConfig(tomlText)
      : validateMainnetWranglerConfig(tomlText, {
          dryRun: parsedArgs.checkOnly,
          env: process.env,
        });

  if (!result.valid) {
    console.error(`DEPLOY GUARD FAILED (${target} / ${configFile}):\n- ${result.errors.join('\n- ')}`);
    process.exit(1);
  }

  console.log(
    `DEPLOY GUARD PASSED (${target} / ${configFile}): worker="${result.extracted.name}", mode="${result.extracted.PI_NETWORK_MODE}", db="${result.extracted.database_name}" (${result.extracted.database_id}).`
  );

  if (parsedArgs.checkOnly) {
    return;
  }

  const deployArgs = ['wrangler', 'deploy', '--config', configFile];
  const res = spawnSync('npx', deployArgs, {
    stdio: 'inherit',
    env: process.env,
  });
  process.exit(res.status ?? 1);
}

const isEntrypoint =
  typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  runCli();
}
