import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

/**
 * Non-destructive exporter: reads an existing local SQLite database in READONLY mode
 * and emits an idempotent SQL dump (INSERT OR IGNORE) ordered safely by foreign-key
 * dependencies for import into Cloudflare D1 via:
 *   npx wrangler d1 execute pi-trade-connect-db --remote --file=<out-file.sql>
 */

const EXPORT_TABLE_ORDER: readonly string[] = [
  'system_settings',
  'categories',
  'users',
  'sessions',
  'buyer_profiles',
  'merchants',
  'merchant_verifications',
  'merchant_stores',
  'products',
  'services',
  'inventory',
  'purchase_requests',
  'seller_offers',
  'matches',
  'orders',
  'order_items',
  'payments',
  'payment_events',
  'transactions',
  'commissions',
  'subscriptions',
  'invoices',
  'refunds',
  'disputes',
  'reviews',
  'api_credentials',
  'webhook_endpoints',
  'webhook_events',
  'notifications',
  'audit_logs',
  'risk_events',
  'admin_actions',
  'idempotency_keys',
  'transaction_notes',
  'favorite_wallets',
  'merchant_recurring_plans',
  'merchant_recurring_subscriptions',
  'quick_send_requests',
  'webauthn_credentials',
  'webauthn_challenges',
];

function escapeSqlValue(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : 'NULL';
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (typeof value === 'boolean') {
    return value ? '1' : '0';
  }
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    const hex = Buffer.from(value).toString('hex');
    return `X'${hex}'`;
  }
  const str = String(value).replace(/'/g, "''");
  return `'${str}'`;
}

export interface ExportSqliteToD1Options {
  sqlitePath: string;
  outPath: string;
}

export interface ExportSqliteToD1Summary {
  sqlitePath: string;
  outPath: string;
  tablesProcessed: number;
  totalRowsExported: number;
  perTableCounts: Record<string, number>;
}

export function exportSqliteToD1Sql(opts: ExportSqliteToD1Options): ExportSqliteToD1Summary {
  const absSqlite = path.resolve(opts.sqlitePath);
  if (!fs.existsSync(absSqlite)) {
    throw new Error(`Source SQLite file not found: ${absSqlite}`);
  }

  const db = new Database(absSqlite, { readonly: true, fileMustExist: true });
  try {
    const existingTables = new Set(
      (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
          .all() as Array<{ name: string }>
      ).map((r) => r.name)
    );

    const lines: string[] = [
      '-- =============================================================================',
      '-- PI TRADE CONNECT — SQLite to Cloudflare D1 Non-Destructive Export',
      `-- Generated: ${new Date().toISOString()}`,
      '-- Apply migrations first (`wrangler d1 migrations apply`), then import this file.',
      '-- Uses INSERT OR IGNORE for idempotent re-runs.',
      '-- =============================================================================',
      '',
    ];

    const perTableCounts: Record<string, number> = {};
    let tablesProcessed = 0;
    let totalRowsExported = 0;

    for (const table of EXPORT_TABLE_ORDER) {
      if (!existingTables.has(table)) continue;
      const colInfo = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (colInfo.length === 0) continue;

      const columns = colInfo.map((c) => c.name);
      const colListSql = columns.map((c) => `"${c}"`).join(', ');
      const rows = db.prepare(`SELECT ${colListSql} FROM "${table}"`).all() as Array<Record<string, unknown>>;

      tablesProcessed += 1;
      perTableCounts[table] = rows.length;
      if (rows.length === 0) continue;

      lines.push(`-- Table: ${table} (${rows.length} rows)`);
      for (const row of rows) {
        const vals = columns.map((col) => escapeSqlValue(row[col])).join(', ');
        lines.push(`INSERT OR IGNORE INTO "${table}" (${colListSql}) VALUES (${vals});`);
        totalRowsExported += 1;
      }
      lines.push('');
    }

    const absOut = path.resolve(opts.outPath);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, lines.join('\n'), 'utf8');

    return {
      sqlitePath: absSqlite,
      outPath: absOut,
      tablesProcessed,
      totalRowsExported,
      perTableCounts,
    };
  } finally {
    db.close();
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return path.basename(entry) === 'export-sqlite-to-d1.ts';
}

if (isMainModule()) {
  const sqlitePath = process.argv[2] || process.env.DATABASE_PATH || './data/pi-trade-connect.db';
  const outPath = process.argv[3] || './data/d1-export.sql';

  try {
    const summary = exportSqliteToD1Sql({ sqlitePath, outPath });
    console.log('\n=== SQLite -> Cloudflare D1 Export Complete ===');
    console.log(`Source SQLite   : ${summary.sqlitePath}`);
    console.log(`Output SQL File : ${summary.outPath}`);
    console.log(`Tables Scanned  : ${summary.tablesProcessed}`);
    console.log(`Rows Exported   : ${summary.totalRowsExported}`);
    console.log('\nNext command to import into D1:');
    console.log(`  npx wrangler d1 execute pi-trade-connect-db --remote --file=${outPath}\n`);
  } catch (err) {
    console.error('Export failed:', (err as Error).message);
    process.exit(1);
  }
}
