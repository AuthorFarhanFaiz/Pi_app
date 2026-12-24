import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const TESTNET_WORKER_NAME = 'pi-app';
export const MAINNET_WORKER_NAME = 'pi-app-mainnet';
export const TESTNET_D1_DATABASE_NAME = 'pi-trade-connect-db';
export const TESTNET_D1_DATABASE_ID = '58608f7e-4d97-40e6-89cc-cc107160110f';
export const PREVIEW_D1_DATABASE_NAME = 'pi-app-preview-db';
export const PREVIEW_D1_DATABASE_ID = '74baa04d-21a6-4db7-a585-1e2af1d3f341';
export const MAINNET_D1_DATABASE_NAME = 'pi-trade-connect-mainnet-db';
export const MAINNET_D1_DATABASE_ID = '2749bf2c-6be3-4ea4-af22-2e03832bc0cc';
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
  errors: string[];
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function stripTomlComments(tomlText: string): string {
  return tomlText
    .split(/\r?\n/)
    .map((line) => {
      let inDouble = false;
      let inSingle = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"' && !inSingle && line[i - 1] !== '\\') {
          inDouble = !inDouble;
        } else if (ch === "'" && !inDouble) {
          inSingle = !inSingle;
        } else if (ch === '#' && !inDouble && !inSingle) {
          return line.slice(0, i);
        }
      }
      return line;
    })
    .filter((line) => line.trim().length > 0)
    .join('\n');
}

function extractTopLevelAndVars(activeToml: string): {
  values: Record<string, string>;
  sectionD1: Record<string, string>;
  hasPreviewD1Section: boolean;
} {
  const values: Record<string, string> = {};
  const sectionD1: Record<string, string> = {};
  let currentSection = 'root';
  let hasPreviewD1Section = false;

  for (const rawLine of activeToml.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const sectionMatch = line.match(/^\[+([^\]]+)\]+$/);
    if (sectionMatch) {
      currentSection = sectionMatch[1].trim();
      if (currentSection.includes('previews.d1_databases')) {
        hasPreviewD1Section = true;
      }
      continue;
    }
    const kvMatch = line.match(/^([A-Za-z0-9_]+)\s*=\s*(.+)$/);
    if (!kvMatch) continue;
    const key = kvMatch[1].trim();
    let rawVal = kvMatch[2].trim();
    if (
      (rawVal.startsWith('"') && rawVal.endsWith('"')) ||
      (rawVal.startsWith("'") && rawVal.endsWith("'"))
    ) {
      rawVal = rawVal.slice(1, -1);
    }

    if (currentSection === 'root' || currentSection === 'vars') {
      values[key] = rawVal;
    } else if (currentSection === 'd1_databases') {
      sectionD1[key] = rawVal;
    } else if (currentSection === 'assets') {
      values[`assets.${key}`] = rawVal;
    }
  }

  return { values, sectionD1, hasPreviewD1Section };
}

function isPlaceholderValue(val: string | undefined): boolean {
  if (!val) return true;
  const trimmed = val.trim();
  if (!trimmed) return true;
  return (
    trimmed.startsWith('<') ||
    trimmed.endsWith('>') ||
    /PROVISION_SEPARATE|MAINNET_PI_DEVELOPER_PORTAL|REPLACE_WITH|CHANGEME/i.test(trimmed)
  );
}

export function inspectVersionedD1Migrations(rootDir = process.cwd()): MigrationInventoryResult {
  const absDir = path.resolve(rootDir, EXPECTED_D1_MIGRATIONS_DIR);
  const errors: string[] = [];
  if (!fs.existsSync(absDir)) {
    return {
      valid: false,
      migrationsDir: EXPECTED_D1_MIGRATIONS_DIR,
      files: [],
      errors: [`Missing D1 migrations directory "${EXPECTED_D1_MIGRATIONS_DIR}".`],
    };
  }

  const files = fs
    .readdirSync(absDir)
    .filter((f) => f.endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b));

  if (files.length < 13) {
    errors.push(`Expected at least 13 versioned SQL migrations (0001..0013), found ${files.length}.`);
  }

  files.forEach((file, idx) => {
    const expectedPrefix = String(idx + 1).padStart(4, '0') + '_';
    if (!file.startsWith(expectedPrefix)) {
      errors.push(`Migration sequence gap or mismatch: expected prefix "${expectedPrefix}" for "${file}".`);
    }
    const content = fs.readFileSync(path.join(absDir, file), 'utf8');
    if (!content.trim()) {
      errors.push(`Migration file "${file}" is empty.`);
    }
    if (/^(<<<<<<<|=======|>>>>>>>)/m.test(content)) {
      errors.push(`Migration file "${file}" contains unresolved merge conflict markers.`);
    }
  });

  return {
    valid: errors.length === 0,
    migrationsDir: EXPECTED_D1_MIGRATIONS_DIR,
    files,
    errors,
  };
}

export function validateTestnetWranglerConfig(tomlText: string): DeployGuardResult {
  const active = stripTomlComments(tomlText);
  const { values, sectionD1 } = extractTopLevelAndVars(active);
  const errors: string[] = [];

  if (values.name !== TESTNET_WORKER_NAME) {
    errors.push(`Expected Testnet Worker name "${TESTNET_WORKER_NAME}", found "${values.name || '(missing)'}".`);
  }
  if (sectionD1.database_name !== TESTNET_D1_DATABASE_NAME) {
    errors.push(
      `Expected Testnet D1 database_name "${TESTNET_D1_DATABASE_NAME}", found "${sectionD1.database_name || '(missing)'}".`
    );
  }
  if (sectionD1.database_id !== TESTNET_D1_DATABASE_ID) {
    errors.push(
      `Expected Testnet D1 database_id "${TESTNET_D1_DATABASE_ID}", found "${sectionD1.database_id || '(missing)'}".`
    );
  }
  if (sectionD1.preview_database_id !== PREVIEW_D1_DATABASE_ID) {
    errors.push(
      `Expected Testnet preview_database_id "${PREVIEW_D1_DATABASE_ID}", found "${sectionD1.preview_database_id || '(missing)'}".`
    );
  }
  if (values.PI_NETWORK_MODE !== 'testnet_live') {
    errors.push(`Testnet wrangler.toml must set PI_NETWORK_MODE="testnet_live", found "${values.PI_NETWORK_MODE || ''}".`);
  }
  if (values.APP_URL !== 'https://testnet.pi-trade-connect.site') {
    errors.push(`Testnet APP_URL must be "https://testnet.pi-trade-connect.site", found "${values.APP_URL || ''}".`);
  }
  if (values.WEBAUTHN_RP_ID !== 'testnet.pi-trade-connect.site') {
    errors.push(
      `Testnet WEBAUTHN_RP_ID must be "testnet.pi-trade-connect.site", found "${values.WEBAUTHN_RP_ID || ''}".`
    );
  }
  if (values.WEBAUTHN_ORIGIN !== 'https://testnet.pi-trade-connect.site') {
    errors.push(
      `Testnet WEBAUTHN_ORIGIN must be "https://testnet.pi-trade-connect.site", found "${values.WEBAUTHN_ORIGIN || ''}".`
    );
  }
  if (values.ENABLE_CUSTODIAL_A2U_PAYOUTS !== 'false') {
    errors.push('Testnet ENABLE_CUSTODIAL_A2U_PAYOUTS must remain "false".');
  }
  if (values.ENABLE_HIGH_VALUE_PAYMENTS !== 'false') {
    errors.push('Testnet ENABLE_HIGH_VALUE_PAYMENTS must remain "false".');
  }
  if (
    active.includes(MAINNET_D1_DATABASE_NAME) ||
    active.includes(MAINNET_D1_DATABASE_ID) ||
    active.includes(MAINNET_WORKER_NAME)
  ) {
    errors.push('Testnet wrangler.toml must never reference Mainnet Worker or Mainnet D1 database names/IDs.');
  }
  if (!values['assets.run_worker_first']?.includes('/validation-key.txt')) {
    errors.push('Testnet [assets] run_worker_first must include "/validation-key.txt".');
  }

  return {
    valid: errors.length === 0,
    target: 'testnet',
    errors,
    extracted: { ...values, ...sectionD1 },
  };
}

export function validateMainnetWranglerConfig(
  tomlText: string,
  options?: { dryRun?: boolean; approvedEnv?: string }
): DeployGuardResult {
  const dryRun = options?.dryRun ?? false;
  const approvedEnv = options?.approvedEnv ?? '';
  const active = stripTomlComments(tomlText);
  const { values, sectionD1, hasPreviewD1Section } = extractTopLevelAndVars(active);
  const errors: string[] = [];

  if (values.name !== MAINNET_WORKER_NAME) {
    errors.push(`Mainnet config must target Worker "${MAINNET_WORKER_NAME}", found "${values.name || '(missing)'}".`);
  }
  if (values.PI_NETWORK_MODE !== 'mainnet') {
    errors.push(`Mainnet config must set PI_NETWORK_MODE="mainnet", found "${values.PI_NETWORK_MODE || ''}".`);
  }
  if (values.APP_URL !== 'https://pi-trade-connect.site') {
    errors.push(`Mainnet APP_URL must be "https://pi-trade-connect.site", found "${values.APP_URL || ''}".`);
  }
  if (values.WEBAUTHN_RP_ID !== 'pi-trade-connect.site') {
    errors.push(`Mainnet WEBAUTHN_RP_ID must be "pi-trade-connect.site", found "${values.WEBAUTHN_RP_ID || ''}".`);
  }
  if (values.WEBAUTHN_ORIGIN !== 'https://pi-trade-connect.site') {
    errors.push(
      `Mainnet WEBAUTHN_ORIGIN must be "https://pi-trade-connect.site", found "${values.WEBAUTHN_ORIGIN || ''}".`
    );
  }
  const origins = (values.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!origins.includes('https://pi-trade-connect.site')) {
    errors.push('Mainnet ALLOWED_ORIGINS must include "https://pi-trade-connect.site".');
  }
  if (origins.some((o) => o.includes('testnet.pi-trade-connect.site') || o.includes('pi-app.farhanfaiz-author'))) {
    errors.push('Mainnet ALLOWED_ORIGINS must not include Testnet hostnames.');
  }
  if (sectionD1.database_name !== MAINNET_D1_DATABASE_NAME) {
    errors.push(
      `Mainnet D1 database_name must be "${MAINNET_D1_DATABASE_NAME}", found "${sectionD1.database_name || '(missing)'}".`
    );
  }
  if (isPlaceholderValue(sectionD1.database_id) || !UUID_REGEX.test(sectionD1.database_id || '')) {
    errors.push(
      `Mainnet D1 database_id must be a provisioned non-placeholder UUID (found "${sectionD1.database_id || ''}").`
    );
  } else if (sectionD1.database_id !== MAINNET_D1_DATABASE_ID) {
    errors.push(
      `Mainnet D1 database_id mismatch: expected "${MAINNET_D1_DATABASE_ID}", found "${sectionD1.database_id}".`
    );
  }
  if (sectionD1.migrations_dir !== EXPECTED_D1_MIGRATIONS_DIR) {
    errors.push(
      `Mainnet D1 migrations_dir must be "${EXPECTED_D1_MIGRATIONS_DIR}", found "${sectionD1.migrations_dir || '(missing)'}".`
    );
  }
  if (hasPreviewD1Section || Boolean(sectionD1.preview_database_id)) {
    errors.push('Mainnet config must not define preview_database_id or [[previews.d1_databases]] bindings.');
  }
  if (
    active.includes(TESTNET_D1_DATABASE_ID) ||
    active.includes(PREVIEW_D1_DATABASE_ID) ||
    sectionD1.database_name === TESTNET_D1_DATABASE_NAME ||
    sectionD1.database_name === PREVIEW_D1_DATABASE_NAME
  ) {
    errors.push('ISOLATION BREACH: Mainnet config must NEVER reuse Testnet or Preview D1 database IDs or names.');
  }
  if (values.ENABLE_CUSTODIAL_A2U_PAYOUTS !== 'false') {
    errors.push('Mainnet ENABLE_CUSTODIAL_A2U_PAYOUTS must remain "false" until Pi Business KYB sign-off.');
  }
  if (values.ENABLE_HIGH_VALUE_PAYMENTS !== 'false') {
    errors.push('Mainnet ENABLE_HIGH_VALUE_PAYMENTS must remain "false" until risk sign-off.');
  }
  if (!values['assets.run_worker_first']?.includes('/validation-key.txt')) {
    errors.push('Mainnet [assets] run_worker_first must include "/validation-key.txt".');
  }

  if (!dryRun) {
    if (approvedEnv !== 'true') {
      errors.push('Live Mainnet deploy blocked: MAINNET_DEPLOY_APPROVED="true" is required for manual founder approval.');
    }
    if (isPlaceholderValue(values.PI_APP_ID)) {
      errors.push(
        `Mainnet PI_APP_ID must be a real Pi Developer Portal App ID before live deploy (found "${values.PI_APP_ID || ''}").`
      );
    }
  }

  return {
    valid: errors.length === 0,
    target: 'mainnet',
    errors,
    extracted: { ...values, ...sectionD1 },
  };
}

export function validateMainnetMigrationGuard(params: {
  tomlText: string;
  configFile?: string;
  databaseName?: string;
  isPreview?: boolean;
  isRemote?: boolean;
  approvedEnv?: string;
  rootDir?: string;
}): DeployGuardResult {
  const configFile = params.configFile ?? 'wrangler.mainnet.toml';
  const databaseName = params.databaseName ?? MAINNET_D1_DATABASE_NAME;
  const errors: string[] = [];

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

  const configResult = validateMainnetWranglerConfig(params.tomlText, { dryRun: true });
  errors.push(...configResult.errors);

  const inventory = inspectVersionedD1Migrations(params.rootDir);
  errors.push(...inventory.errors);

  if (params.isRemote && params.approvedEnv !== 'true') {
    errors.push(
      'Remote Mainnet migration blocked: MAINNET_MIGRATE_APPROVED="true" is required for explicit operator approval.'
    );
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

function runCli(): void {
  const args = process.argv.slice(2);
  const target = args[0];
  const checkOnly = args.includes('--check-only') || args.includes('--dry-run');

  if (target === 'migrate-mainnet') {
    const isPreview = args.includes('--preview');
    const isRemote = args.includes('--remote');
    const isLocal = args.includes('--local');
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
      isPreview,
      isRemote,
      approvedEnv: process.env.MAINNET_MIGRATE_APPROVED,
    });

    if (!result.valid) {
      console.error(`MAINNET MIGRATION GUARD FAILED:\n- ${result.errors.join('\n- ')}`);
      process.exit(1);
    }

    console.log(
      `MAINNET MIGRATION GUARD PASSED: db="${result.extracted.database_name}" (${result.extracted.database_id}), migrations_dir="${result.extracted.migrations_dir}", files=${result.extracted.migrationCount}.`
    );

    if (checkOnly || (!isLocal && !isRemote)) {
      return;
    }

    const modeFlag = isRemote ? '--remote' : '--local';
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

  if (target !== 'testnet' && target !== 'mainnet') {
    console.error('Usage: tsx scripts/deploy-guard.ts <testnet|mainnet|migrate-mainnet> [--check-only|--local|--remote]');
    process.exit(1);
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
          dryRun: checkOnly,
          approvedEnv: process.env.MAINNET_DEPLOY_APPROVED,
        });

  if (!result.valid) {
    console.error(`DEPLOY GUARD FAILED (${target} / ${configFile}):\n- ${result.errors.join('\n- ')}`);
    process.exit(1);
  }

  console.log(
    `DEPLOY GUARD PASSED (${target} / ${configFile}): worker="${result.extracted.name}", mode="${result.extracted.PI_NETWORK_MODE}", db="${result.extracted.database_name}" (${result.extracted.database_id}).`
  );

  if (checkOnly) {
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
