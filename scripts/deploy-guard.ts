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

export interface DeployGuardResult {
  valid: boolean;
  target: 'testnet' | 'mainnet';
  errors: string[];
  extracted: Record<string, string>;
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
} {
  const values: Record<string, string> = {};
  const sectionD1: Record<string, string> = {};
  let currentSection = 'root';

  for (const rawLine of activeToml.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const sectionMatch = line.match(/^\[+([^\]]+)\]+$/);
    if (sectionMatch) {
      currentSection = sectionMatch[1].trim();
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

  return { values, sectionD1 };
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
  if (active.includes(MAINNET_D1_DATABASE_NAME) || active.includes(MAINNET_WORKER_NAME)) {
    errors.push('Testnet wrangler.toml must never reference Mainnet Worker or Mainnet D1 database names.');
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
  const { values, sectionD1 } = extractTopLevelAndVars(active);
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
    if (isPlaceholderValue(sectionD1.database_id) || !UUID_REGEX.test(sectionD1.database_id || '')) {
      errors.push(
        `Mainnet D1 database_id must be a provisioned non-placeholder UUID before live deploy (found "${sectionD1.database_id || ''}").`
      );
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

function runCli(): void {
  const args = process.argv.slice(2);
  const target = args[0];
  const checkOnly = args.includes('--check-only') || args.includes('--dry-run');

  if (target !== 'testnet' && target !== 'mainnet') {
    console.error('Usage: tsx scripts/deploy-guard.ts <testnet|mainnet> [--check-only]');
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
    `DEPLOY GUARD PASSED (${target} / ${configFile}): worker="${result.extracted.name}", mode="${result.extracted.PI_NETWORK_MODE}", db="${result.extracted.database_name}".`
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
