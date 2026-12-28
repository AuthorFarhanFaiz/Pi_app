import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createWorkerApp } from '../../apps/worker/src/index.ts';
import {
  buildConfigDiagnostics,
  buildPublicClientConfig,
  loadWorkerConfig,
} from '../../apps/worker/src/config.ts';
import { WorkerPiNetworkClient } from '../../apps/worker/src/pi-client.ts';
import type { WorkerEnv } from '../../apps/worker/src/types.ts';
import {
  checkDisallowedEnvOverrides,
  EXPECTED_D1_MIGRATIONS_DIR,
  inspectVersionedD1Migrations,
  MAINNET_D1_DATABASE_ID,
  MAINNET_D1_DATABASE_NAME,
  MAINNET_WORKER_NAME,
  parseGuardCliArgs,
  PREVIEW_D1_DATABASE_ID,
  PREVIEW_D1_DATABASE_NAME,
  TESTNET_D1_DATABASE_ID,
  TESTNET_D1_DATABASE_NAME,
  TESTNET_PI_APP_ID,
  TESTNET_WORKER_NAME,
  validateMainnetMigrationGuard,
  validateMainnetWranglerConfig,
  validateTestnetWranglerConfig,
} from '../../scripts/deploy-guard.ts';

const VALID_CLOUDFLARE_ENV = {
  CLOUDFLARE_API_TOKEN: 'cf_mainnet_api_token_valid_0123456789abcdef',
  CLOUDFLARE_ACCOUNT_ID: '0123456789abcdef0123456789abcdef',
};

const ROOT = process.cwd();
const TESTNET_VALIDATION_KEY =
  '0760aad7fd2839b0a2980df0e712d96b631da8bd3d100db938f04437cef7b85e97825b86426a0af96c93786c80f2f59ee7c9bd422cc8b7589108512cf866e255';
const MAINNET_VALIDATION_KEY =
  'cc75dc072a84b54da9866462b17663563cc2d6428089987cb163094d4c1a535f8908d1117c73813d5742a39d54d57b9927c9d4159e0acef36e189e5a4c9285d6';

function createMemoryD1(): { sqlite: Database.Database; d1: D1Database } {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const migrationsDir = path.resolve(ROOT, 'database/d1/migrations');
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
            last_row_id: Number(info.lastInsertRowid),
            changed_db: info.changes > 0,
            changes: info.changes,
          },
        };
      },
      async raw<T = unknown[]>(): Promise<T[]> {
        return sqlite.prepare(sql).raw().all(...boundArgs) as T[];
      },
    } as unknown as D1PreparedStatement;
  }

  const d1: D1Database = {
    prepare(query: string) {
      return makePrepared(query);
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]) {
      const results: D1Result<T>[] = [];
      for (const stmt of statements) {
        results.push(await stmt.run<T>());
      }
      return results;
    },
    async exec(query: string) {
      sqlite.exec(query);
      return { count: 1, duration: 0.1 };
    },
    async dump() {
      return new ArrayBuffer(0);
    },
  } as unknown as D1Database;

  return { sqlite, d1 };
}

describe('Isolated Mainnet Production Configuration & Safeguards', () => {
  it('enforces strict Testnet (wrangler.toml) vs Mainnet (wrangler.mainnet.toml) config, D1, domain, and CORS isolation', () => {
    const testnetToml = fs.readFileSync(path.resolve(ROOT, 'wrangler.toml'), 'utf8');
    const mainnetToml = fs.readFileSync(path.resolve(ROOT, 'wrangler.mainnet.toml'), 'utf8');

    const testnetCheck = validateTestnetWranglerConfig(testnetToml);
    expect(testnetCheck.valid).toBe(true);
    expect(testnetCheck.errors).toEqual([]);
    expect(testnetCheck.extracted.name).toBe(TESTNET_WORKER_NAME);
    expect(testnetCheck.extracted.PI_NETWORK_MODE).toBe('testnet_live');
    expect(testnetCheck.extracted.APP_URL).toBe('https://testnet.pi-trade-connect.site');
    expect(testnetCheck.extracted.database_id).toBe(TESTNET_D1_DATABASE_ID);

    const mainnetDryCheck = validateMainnetWranglerConfig(mainnetToml, { dryRun: true });
    expect(mainnetDryCheck.valid).toBe(true);
    expect(mainnetDryCheck.errors).toEqual([]);
    expect(mainnetDryCheck.extracted.name).toBe(MAINNET_WORKER_NAME);
    expect(mainnetDryCheck.extracted.PI_NETWORK_MODE).toBe('mainnet');
    expect(mainnetDryCheck.extracted.APP_URL).toBe('https://pi-trade-connect.site');
    expect(mainnetDryCheck.extracted.WEBAUTHN_RP_ID).toBe('pi-trade-connect.site');
    expect(mainnetDryCheck.extracted.WEBAUTHN_ORIGIN).toBe('https://pi-trade-connect.site');
    expect(mainnetDryCheck.extracted.database_name).toBe(MAINNET_D1_DATABASE_NAME);
    expect(mainnetDryCheck.extracted.database_id).toBe('2749bf2c-6be3-4ea4-af22-2e03832bc0cc');
    expect(mainnetDryCheck.extracted.migrations_dir).toBe(EXPECTED_D1_MIGRATIONS_DIR);

    // Zero shared D1 IDs or hostnames between environments
    expect(mainnetDryCheck.extracted.database_id).not.toBe(TESTNET_D1_DATABASE_ID);
    expect(mainnetDryCheck.extracted.database_id).not.toBe(PREVIEW_D1_DATABASE_ID);
    expect(mainnetDryCheck.extracted.ALLOWED_ORIGINS).toContain('https://pi-trade-connect.site');
    expect(mainnetDryCheck.extracted.ALLOWED_ORIGINS).toContain(
      'https://pi-app-mainnet.farhanfaiz-author.workers.dev'
    );
    expect(mainnetDryCheck.extracted.ALLOWED_ORIGINS).not.toContain('testnet.pi-trade-connect.site');

    // Custom domain routes remain disabled/commented in wrangler.mainnet.toml until DNS & ownership are confirmed
    const activeMainnetLines = mainnetToml
      .split(/\r?\n/)
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n');
    expect(activeMainnetLines).not.toMatch(/^\s*routes\s*=/m);
    expect(activeMainnetLines).not.toContain('custom_domain = true');

    // Safety flags locked to false in both environments
    expect(testnetCheck.extracted.ENABLE_CUSTODIAL_A2U_PAYOUTS).toBe('false');
    expect(testnetCheck.extracted.ENABLE_HIGH_VALUE_PAYMENTS).toBe('false');
    expect(mainnetDryCheck.extracted.ENABLE_CUSTODIAL_A2U_PAYOUTS).toBe('false');
    expect(mainnetDryCheck.extracted.ENABLE_HIGH_VALUE_PAYMENTS).toBe('false');

    // Validation key static files are preserved separately and unmodified
    expect(fs.readFileSync(path.resolve(ROOT, 'public/validation-key.txt'), 'utf8').trim()).toBe(
      TESTNET_VALIDATION_KEY
    );
    expect(
      fs.readFileSync(path.resolve(ROOT, 'infrastructure/cloudflare/mainnet-public/validation-key.txt'), 'utf8')
    ).toBe(MAINNET_VALIDATION_KEY);
  });

  it('rejects cross-environment contamination, malformed TOML, duplicate D1 bindings/sections, missing secrets, and approval bypass attempts', () => {
    const mainnetToml = fs.readFileSync(path.resolve(ROOT, 'wrangler.mainnet.toml'), 'utf8');
    const testnetToml = fs.readFileSync(path.resolve(ROOT, 'wrangler.toml'), 'utf8');

    // 1. Live Mainnet deploy MUST fail without MAINNET_DEPLOY_APPROVED="true", secret attestation, CF tokens, and real PI_APP_ID
    const unapprovedLive = validateMainnetWranglerConfig(mainnetToml, {
      dryRun: false,
      env: {},
    });
    expect(unapprovedLive.valid).toBe(false);
    expect(unapprovedLive.errors.some((e) => e.includes('MAINNET_DEPLOY_APPROVED'))).toBe(true);
    expect(unapprovedLive.errors.some((e) => e.includes('MAINNET_WORKER_SECRETS_PROVISIONED'))).toBe(true);
    expect(unapprovedLive.errors.some((e) => e.includes('CLOUDFLARE_API_TOKEN'))).toBe(true);
    expect(unapprovedLive.errors.some((e) => e.includes('CLOUDFLARE_ACCOUNT_ID'))).toBe(true);
    expect(unapprovedLive.extracted.PI_APP_ID).toBe('trade-connect-pi-zq2q');

    // Rejects live deploy if PI_APP_ID is still placeholder or Testnet App ID, even when approvals & tokens exist
    const placeholderMainnetToml = mainnetToml.replace(
      'trade-connect-pi-zq2q',
      '<MAINNET_PI_DEVELOPER_PORTAL_APP_ID>'
    );
    const liveWithPlaceholderAppId = validateMainnetWranglerConfig(placeholderMainnetToml, {
      dryRun: false,
      env: {
        ...VALID_CLOUDFLARE_ENV,
        MAINNET_DEPLOY_APPROVED: 'true',
        MAINNET_WORKER_SECRETS_PROVISIONED: 'true',
      },
    });
    expect(liveWithPlaceholderAppId.valid).toBe(false);
    expect(liveWithPlaceholderAppId.errors.some((e) => e.includes('PI_APP_ID'))).toBe(true);

    const validLiveMainnetToml = mainnetToml;

    const liveWithTestnetAppId = validateMainnetWranglerConfig(
      mainnetToml.replace('trade-connect-pi-zq2q', TESTNET_PI_APP_ID),
      {
        dryRun: false,
        env: {
          ...VALID_CLOUDFLARE_ENV,
          MAINNET_DEPLOY_APPROVED: 'true',
          MAINNET_WORKER_SECRETS_PROVISIONED: 'true',
        },
      }
    );
    expect(liveWithTestnetAppId.valid).toBe(false);

    // Rejects missing or placeholder Mainnet Cloudflare credentials or missing Worker secret verification
    expect(
      validateMainnetWranglerConfig(validLiveMainnetToml, {
        dryRun: false,
        env: {
          CLOUDFLARE_API_TOKEN: 'replace-with-cf-token',
          CLOUDFLARE_ACCOUNT_ID: VALID_CLOUDFLARE_ENV.CLOUDFLARE_ACCOUNT_ID,
          MAINNET_DEPLOY_APPROVED: 'true',
          MAINNET_WORKER_SECRETS_PROVISIONED: 'true',
        },
      }).valid
    ).toBe(false);

    expect(
      validateMainnetWranglerConfig(validLiveMainnetToml, {
        dryRun: false,
        env: {
          ...VALID_CLOUDFLARE_ENV,
          MAINNET_DEPLOY_APPROVED: 'true',
          MAINNET_WORKER_SECRETS_PROVISIONED: 'false',
        },
      }).valid
    ).toBe(false);

    // 2. Malformed TOML, duplicate [vars] section, and duplicate keys MUST fail closed structurally
    expect(validateMainnetWranglerConfig('name = "unclosed\n[vars', { dryRun: true }).valid).toBe(false);
    expect(
      validateMainnetWranglerConfig(`${mainnetToml}\n[vars]\nEXTRA = "dup_section"\n`, { dryRun: true }).valid
    ).toBe(false);
    expect(
      validateMainnetWranglerConfig(`${mainnetToml}\nPI_NETWORK_MODE = "testnet_live"\n`, { dryRun: true }).valid
    ).toBe(false);

    // 3. Duplicate [[d1_databases]] binding, missing binding, preview_database_id, or [previews]/[env] sections MUST fail closed
    const duplicateD1Toml = `${mainnetToml}\n[[d1_databases]]\nbinding = "DB"\ndatabase_name = "pi-trade-connect-db"\ndatabase_id = "${TESTNET_D1_DATABASE_ID}"\n`;
    const duplicateD1Res = validateMainnetWranglerConfig(duplicateD1Toml, { dryRun: true });
    expect(duplicateD1Res.valid).toBe(false);
    expect(duplicateD1Res.errors.some((e) => e.includes('exactly 1 [[d1_databases]]'))).toBe(true);

    const previewSubSectionToml = `${mainnetToml}\n[previews.vars]\nPI_NETWORK_MODE = "testnet_live"\n`;
    expect(validateMainnetWranglerConfig(previewSubSectionToml, { dryRun: true }).valid).toBe(false);

    const envOverrideToml = `${mainnetToml}\n[env.staging]\nname = "pi-app"\n`;
    expect(validateMainnetWranglerConfig(envOverrideToml, { dryRun: true }).valid).toBe(false);

    // 4. Mainnet reusing Testnet, Preview, or unknown D1 database_id or Testnet Worker name MUST fail closed
    const sharedTestnetDbToml = mainnetToml.replace(MAINNET_D1_DATABASE_ID, TESTNET_D1_DATABASE_ID);
    const sharedTestnetRes = validateMainnetWranglerConfig(sharedTestnetDbToml, { dryRun: true });
    expect(sharedTestnetRes.valid).toBe(false);
    expect(sharedTestnetRes.errors.some((e) => e.includes('ISOLATION BREACH'))).toBe(true);

    const sharedPreviewDbToml = mainnetToml.replace(MAINNET_D1_DATABASE_ID, PREVIEW_D1_DATABASE_ID);
    expect(validateMainnetWranglerConfig(sharedPreviewDbToml, { dryRun: true }).valid).toBe(false);

    const wrongUuidToml = mainnetToml.replace(MAINNET_D1_DATABASE_ID, '11111111-2222-3333-4444-555555555555');
    expect(validateMainnetWranglerConfig(wrongUuidToml, { dryRun: true }).valid).toBe(false);

    const wrongWorkerNameToml = mainnetToml.replace('name = "pi-app-mainnet"', 'name = "pi-app"');
    expect(validateMainnetWranglerConfig(wrongWorkerNameToml, { dryRun: true }).valid).toBe(false);

    // 5. Testnet switching to mainnet mode MUST fail closed
    const corruptedTestnet = testnetToml.replace('PI_NETWORK_MODE = "testnet_live"', 'PI_NETWORK_MODE = "mainnet"');
    expect(validateTestnetWranglerConfig(corruptedTestnet).valid).toBe(false);

    // 6. Enabling custodial A2U payouts or high-value payments MUST fail closed
    const unsafeA2uMainnet = mainnetToml.replace(
      /^ENABLE_CUSTODIAL_A2U_PAYOUTS = "false"/m,
      'ENABLE_CUSTODIAL_A2U_PAYOUTS = "true"'
    );
    expect(validateMainnetWranglerConfig(unsafeA2uMainnet, { dryRun: true }).valid).toBe(false);

    const unsafeHighValMainnet = mainnetToml.replace(
      /^ENABLE_HIGH_VALUE_PAYMENTS = "false"/m,
      'ENABLE_HIGH_VALUE_PAYMENTS = "true"'
    );
    expect(validateMainnetWranglerConfig(unsafeHighValMainnet, { dryRun: true }).valid).toBe(false);

    // 6b. Enabling Testnet A2U eligibility or referencing Testnet A2U wallet/service vars in Mainnet MUST fail closed
    const unsafeTestnetA2uMainnet = `${mainnetToml}\nENABLE_TESTNET_A2U_ELIGIBILITY = "true"\n`;
    expect(validateMainnetWranglerConfig(unsafeTestnetA2uMainnet, { dryRun: true }).valid).toBe(false);

    const unsafeSeedVarMainnet = `${mainnetToml}\nPI_TESTNET_WALLET_PRIVATE_SEED = "dummy"\n`;
    expect(validateMainnetWranglerConfig(unsafeSeedVarMainnet, { dryRun: true }).valid).toBe(false);

    const unsafeNodeUrlMainnet = `${mainnetToml}\nPI_A2U_NODE_SERVICE_URL = "https://a2u.example.com"\n`;
    expect(validateMainnetWranglerConfig(unsafeNodeUrlMainnet, { dryRun: true }).valid).toBe(false);

    // 7. Provisioned valid Mainnet TOML with explicit approval, secrets attestation, and CF credentials succeeds
    const approvedValid = validateMainnetWranglerConfig(validLiveMainnetToml, {
      dryRun: false,
      env: {
        ...VALID_CLOUDFLARE_ENV,
        MAINNET_DEPLOY_APPROVED: 'true',
        MAINNET_WORKER_SECRETS_PROVISIONED: 'true',
      },
    });
    expect(approvedValid.valid).toBe(true);
  });

  it('prevents CLI/env redirect bypasses, enforces dual remote migration readiness gates, and validates future-safe D1 migration sequences', () => {
    const mainnetToml = fs.readFileSync(path.resolve(ROOT, 'wrangler.mainnet.toml'), 'utf8');

    const inventory = inspectVersionedD1Migrations(ROOT);
    expect(inventory.valid).toBe(true);
    expect(inventory.errors).toEqual([]);
    expect(inventory.files.length).toBeGreaterThanOrEqual(15);
    expect(inventory.files[0]).toBe('0001_initial_schema.sql');
    expect(inventory.files).toContain('0013_commerce_cart_sync_lifecycle.sql');
    expect(inventory.files).toContain('0014_testnet_a2u_eligibility.sql');
    expect(inventory.files).toContain('0016_buyer_protection_evidence_disputes.sql');
    expect(inventory.files).toContain('0017_support_tickets.sql');
    expect(inventory.files).toContain('0018_pi_recipient_claims.sql');
    expect(inventory.files[inventory.files.length - 1]).toBe('0018_pi_recipient_claims.sql');

    // Valid isolated Mainnet check-only guard
    const validLocalCheck = validateMainnetMigrationGuard({
      tomlText: mainnetToml,
      configFile: 'wrangler.mainnet.toml',
      databaseName: MAINNET_D1_DATABASE_NAME,
      isRemote: false,
      rootDir: ROOT,
    });
    expect(validLocalCheck.valid).toBe(true);
    expect(validLocalCheck.extracted.database_id).toBe('2749bf2c-6be3-4ea4-af22-2e03832bc0cc');

    // Blocks CLI redirect arguments and conflicting environment overrides
    expect(parseGuardCliArgs(['migrate-mainnet', '--remote', '--config', 'wrangler.toml']).valid).toBe(false);
    expect(parseGuardCliArgs(['migrate-mainnet', '--remote', '--database', 'pi-trade-connect-db']).valid).toBe(false);
    expect(parseGuardCliArgs(['migrate-mainnet', '--preview']).valid).toBe(false);
    expect(parseGuardCliArgs(['migrate-mainnet', '--local', '--remote']).valid).toBe(false);
    expect(parseGuardCliArgs(['mainnet', '--config', 'wrangler.toml']).valid).toBe(false);
    expect(parseGuardCliArgs(['migrate-mainnet', '--check-only']).valid).toBe(true);

    expect(
      checkDisallowedEnvOverrides('migrate-mainnet', { WRANGLER_CONFIG: 'wrangler.toml' }).length
    ).toBeGreaterThan(0);
    expect(
      checkDisallowedEnvOverrides('migrate-mainnet', { D1_DATABASE_ID: TESTNET_D1_DATABASE_ID }).length
    ).toBeGreaterThan(0);
    expect(
      checkDisallowedEnvOverrides('migrate-mainnet', { PI_NETWORK_MODE: 'testnet_live' }).length
    ).toBeGreaterThan(0);

    // Blocks wrangler.toml config, Testnet DB name, Preview DB name, --preview flag, and env override in migration guard
    expect(
      validateMainnetMigrationGuard({
        tomlText: mainnetToml,
        configFile: 'wrangler.toml',
        databaseName: MAINNET_D1_DATABASE_NAME,
        rootDir: ROOT,
      }).valid
    ).toBe(false);
    expect(
      validateMainnetMigrationGuard({
        tomlText: mainnetToml,
        configFile: 'wrangler.mainnet.toml',
        databaseName: TESTNET_D1_DATABASE_NAME,
        rootDir: ROOT,
      }).valid
    ).toBe(false);
    expect(
      validateMainnetMigrationGuard({
        tomlText: mainnetToml,
        configFile: 'wrangler.mainnet.toml',
        databaseName: PREVIEW_D1_DATABASE_NAME,
        rootDir: ROOT,
      }).valid
    ).toBe(false);
    expect(
      validateMainnetMigrationGuard({
        tomlText: mainnetToml,
        configFile: 'wrangler.mainnet.toml',
        databaseName: MAINNET_D1_DATABASE_NAME,
        isPreview: true,
        rootDir: ROOT,
      }).valid
    ).toBe(false);

    // Remote migration MUST fail without ALL of: MAINNET_MIGRATE_APPROVED, MAINNET_READINESS_VERIFIED, and valid CF tokens
    const unapprovedRemote = validateMainnetMigrationGuard({
      tomlText: mainnetToml,
      configFile: 'wrangler.mainnet.toml',
      databaseName: MAINNET_D1_DATABASE_NAME,
      isRemote: true,
      env: { ...VALID_CLOUDFLARE_ENV },
      rootDir: ROOT,
    });
    expect(unapprovedRemote.valid).toBe(false);
    expect(unapprovedRemote.errors.some((e) => e.includes('MAINNET_MIGRATE_APPROVED'))).toBe(true);
    expect(unapprovedRemote.errors.some((e) => e.includes('MAINNET_READINESS_VERIFIED'))).toBe(true);

    // Approval alone without separate readiness verification MUST fail closed
    const missingReadinessRemote = validateMainnetMigrationGuard({
      tomlText: mainnetToml,
      configFile: 'wrangler.mainnet.toml',
      databaseName: MAINNET_D1_DATABASE_NAME,
      isRemote: true,
      env: {
        ...VALID_CLOUDFLARE_ENV,
        MAINNET_MIGRATE_APPROVED: 'true',
      },
      rootDir: ROOT,
    });
    expect(missingReadinessRemote.valid).toBe(false);
    expect(missingReadinessRemote.errors.some((e) => e.includes('MAINNET_READINESS_VERIFIED'))).toBe(true);

    // Succeeds ONLY when approval, separate readiness verification, and Cloudflare tokens are all present
    const approvedRemote = validateMainnetMigrationGuard({
      tomlText: mainnetToml,
      configFile: 'wrangler.mainnet.toml',
      databaseName: MAINNET_D1_DATABASE_NAME,
      isRemote: true,
      env: {
        ...VALID_CLOUDFLARE_ENV,
        MAINNET_MIGRATE_APPROVED: 'true',
        MAINNET_READINESS_VERIFIED: 'true',
      },
      rootDir: ROOT,
    });
    expect(approvedRemote.valid).toBe(true);

    // Future-safe migration sequence validation (supports 4+ digits, detects duplicates, gaps, conflicts, invalid names)
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ptc-migrations-'));
    try {
      const migDir = path.join(tmpRoot, 'database', 'd1', 'migrations');
      fs.mkdirSync(migDir, { recursive: true });
      for (let i = 1; i <= 15; i++) {
        fs.writeFileSync(
          path.join(migDir, `${String(i).padStart(4, '0')}_step.sql`),
          'SELECT 1;\n',
          'utf8'
        );
      }
      expect(inspectVersionedD1Migrations(tmpRoot).valid).toBe(true);

      // Duplicate migration number detected
      fs.writeFileSync(path.join(migDir, '0015_duplicate.sql'), 'SELECT 1;\n', 'utf8');
      const dupRes = inspectVersionedD1Migrations(tmpRoot);
      expect(dupRes.valid).toBe(false);
      expect(dupRes.errors.some((e) => e.includes('Duplicate migration number 15'))).toBe(true);
      fs.unlinkSync(path.join(migDir, '0015_duplicate.sql'));

      // Gap/missing migration number detected (0015 -> 0017)
      fs.writeFileSync(path.join(migDir, '0017_gap.sql'), 'SELECT 1;\n', 'utf8');
      const gapRes = inspectVersionedD1Migrations(tmpRoot);
      expect(gapRes.valid).toBe(false);
      expect(gapRes.errors.some((e) => e.includes('Missing migration number'))).toBe(true);
      fs.unlinkSync(path.join(migDir, '0017_gap.sql'));

      // Unresolved merge conflict marker inside SQL file detected
      fs.writeFileSync(path.join(migDir, '0015_conflict.sql'), '<<<<<<< HEAD\nSELECT 1;\n>>>>>>> main\n', 'utf8');
      const conflictRes = inspectVersionedD1Migrations(tmpRoot);
      expect(conflictRes.valid).toBe(false);
      expect(conflictRes.errors.some((e) => e.includes('conflict markers'))).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('isolates Worker Pi SDK mode, blocks sandbox payloads & cross-network refunds on Mainnet, and fails closed on missing Mainnet credentials', async () => {
    const { sqlite, d1 } = createMemoryD1();
    try {
      const incompleteMainnetEnv: Partial<WorkerEnv> = {
        DB: d1,
        ENVIRONMENT: 'production',
        APP_URL: 'https://pi-trade-connect.site',
        ALLOWED_ORIGINS:
          'https://pi-trade-connect.site,https://www.pi-trade-connect.site,https://pi-app-mainnet.farhanfaiz-author.workers.dev',
        WEBAUTHN_RP_ID: 'pi-trade-connect.site',
        WEBAUTHN_ORIGIN: 'https://pi-trade-connect.site',
        PI_NETWORK_MODE: 'mainnet',
        PI_API_BASE_URL: 'https://api.minepi.com/v2',
        PI_APP_ID: '<MAINNET_PI_DEVELOPER_PORTAL_APP_ID>',
        ENABLE_CUSTODIAL_A2U_PAYOUTS: 'false',
        ENABLE_HIGH_VALUE_PAYMENTS: 'false',
        SESSION_SECRET: 'mainnet-isolated-session-secret-0123456789abcdef',
        COOKIE_SECRET: 'mainnet-isolated-cookie-secret-0123456789abcdef',
        WEBHOOK_SIGNING_SECRET: 'mainnet-isolated-webhook-secret-0123456789abcdef',
        CREDENTIAL_ENCRYPTION_KEY: 'mainnet-isolated-cred-key-0123456789abcdef',
      };

      const cfg = loadWorkerConfig(incompleteMainnetEnv);
      expect(cfg.piNetworkMode).toBe('mainnet');
      expect(cfg.piAppId).toBe('');
      expect(cfg.enableCustodialA2uPayouts).toBe(false);
      expect(cfg.enableHighValuePayments).toBe(false);

      const pubCfg = await buildPublicClientConfig(cfg, d1, undefined, undefined, incompleteMainnetEnv);
      expect(pubCfg.piNetworkMode).toBe('mainnet');
      expect(pubCfg.piSdkSandboxMode).toBe(false);
      expect(pubCfg.sandboxHarnessActive).toBe(false);
      expect(pubCfg.custodialA2uPayoutsEnabled).toBe(false);
      expect(pubCfg.highValuePaymentsEnabled).toBe(false);
      expect(pubCfg.piCredentialsConfigured.appId).toBe(false);
      expect(pubCfg.piCredentialsConfigured.serverApiKey).toBe(false);

      const diag = await buildConfigDiagnostics(cfg, d1, incompleteMainnetEnv);
      expect(diag.overallReady).toBe(false);
      expect(diag.complianceGates.mainnetCommercialReady).toBe(false);
      expect(diag.errors.some((e: string) => e.includes('PI_API_KEY'))).toBe(true);
      expect(diag.errors.some((e: string) => e.includes('PI_APP_ID'))).toBe(true);

      // WorkerPiNetworkClient in mainnet mode enforces strict non-sandbox & non-testnet guards
      const mainnetClient = new WorkerPiNetworkClient({
        mode: 'mainnet',
        apiKey: 'live_mainnet_server_key_0123456789abcdef',
      });
      expect(mainnetClient.isSandboxHarnessActive()).toBe(false);
      await expect(mainnetClient.verifyUserAccessToken('pi_sandbox_token_123456')).rejects.toThrow(/rejected/);
      await expect(mainnetClient.getPayment('pi_sandbox_pay_123456')).rejects.toThrow(/strictly rejected/);
      await expect(
        mainnetClient.verifyRefundTransaction({
          refundTxid: 'a'.repeat(64),
          expectedAmountStroops: 10_000_000,
          expectedNetwork: 'TESTNET',
        })
      ).rejects.toThrow(/Mainnet server cannot verify a Testnet refund transaction/);
    } finally {
      sqlite.close();
    }
  });

  it('serves Mainnet /validation-key.txt on pi-trade-connect.site & workers.dev while preserving Testnet validation-key.txt on pi-app', async () => {
    const { sqlite, d1 } = createMemoryD1();
    try {
      const app = createWorkerApp();
      const assetsStub = {
        fetch: async () =>
          new Response(TESTNET_VALIDATION_KEY, {
            status: 200,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          }),
      } as unknown as Fetcher;

      const baseSecrets = {
        SESSION_SECRET: 'isolated-session-secret-32-chars-0001',
        COOKIE_SECRET: 'isolated-cookie-secret-32-chars-0002',
        WEBHOOK_SIGNING_SECRET: 'isolated-webhook-secret-32-chars-0003',
        CREDENTIAL_ENCRYPTION_KEY: 'isolated-cred-key-32-chars-00000004',
        ENVIRONMENT: 'production',
        ASSETS: assetsStub,
        DB: d1,
      };

      const mainnetWorkerEnv: WorkerEnv = {
        ...baseSecrets,
        APP_URL: 'https://pi-trade-connect.site',
        ALLOWED_ORIGINS:
          'https://pi-trade-connect.site,https://www.pi-trade-connect.site,https://pi-app-mainnet.farhanfaiz-author.workers.dev',
        PI_NETWORK_MODE: 'mainnet',
        PI_APP_ID: 'trade-connect-pi-mainnet',
        PI_API_KEY: 'live_mainnet_key_0123456789abcdef',
        ENABLE_CUSTODIAL_A2U_PAYOUTS: 'false',
        ENABLE_HIGH_VALUE_PAYMENTS: 'false',
      } as WorkerEnv;

      const testnetWorkerEnv: WorkerEnv = {
        ...baseSecrets,
        APP_URL: 'https://testnet.pi-trade-connect.site',
        ALLOWED_ORIGINS: 'https://testnet.pi-trade-connect.site,https://pi-app.farhanfaiz-author.workers.dev',
        PI_NETWORK_MODE: 'testnet_live',
        PI_APP_ID: 'trade-connect-pi-bcay',
        PI_API_KEY: 'live_testnet_key_0123456789abcdef',
        ENABLE_CUSTODIAL_A2U_PAYOUTS: 'false',
        ENABLE_HIGH_VALUE_PAYMENTS: 'false',
      } as WorkerEnv;

      // Mainnet custom domain & workers.dev both return exact 128-char Mainnet plain-text key
      for (const url of [
        'https://pi-trade-connect.site/validation-key.txt',
        'https://pi-app-mainnet.farhanfaiz-author.workers.dev/validation-key.txt',
      ]) {
        const res = await app.request(url, {}, mainnetWorkerEnv);
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toContain('text/plain');
        expect(await res.text()).toBe(MAINNET_VALIDATION_KEY);
      }

      // Mainnet public config reports piSdkSandboxMode: false and safety flags disabled
      const mainnetPubRes = await app.request('https://pi-trade-connect.site/api/v1/config/public', {}, mainnetWorkerEnv);
      expect(mainnetPubRes.status).toBe(200);
      const mainnetPub = (await mainnetPubRes.json()) as {
        piNetworkMode: string;
        piSdkSandboxMode: boolean;
        custodialA2uPayoutsEnabled: boolean;
        highValuePaymentsEnabled: boolean;
      };
      expect(mainnetPub).toMatchObject({
        piNetworkMode: 'mainnet',
        piSdkSandboxMode: false,
        custodialA2uPayoutsEnabled: false,
        highValuePaymentsEnabled: false,
      });

      // Existing Testnet worker keeps Testnet key and piSdkSandboxMode: true
      const testnetKeyRes = await app.request(
        'https://testnet.pi-trade-connect.site/validation-key.txt',
        {},
        testnetWorkerEnv
      );
      expect(testnetKeyRes.status).toBe(200);
      expect(await testnetKeyRes.text()).toBe(TESTNET_VALIDATION_KEY);

      const testnetPubRes = await app.request(
        'https://testnet.pi-trade-connect.site/api/v1/config/public',
        {},
        testnetWorkerEnv
      );
      expect(testnetPubRes.status).toBe(200);
      const testnetPub = (await testnetPubRes.json()) as {
        piNetworkMode: string;
        piSdkSandboxMode: boolean;
      };
      expect(testnetPub.piNetworkMode).toBe('testnet_live');
      expect(testnetPub.piSdkSandboxMode).toBe(true);
    } finally {
      sqlite.close();
    }
  });
});
