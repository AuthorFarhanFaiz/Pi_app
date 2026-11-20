import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

let dbInstance: Database.Database | null = null;

export function getDatabasePath(): string {
  return process.env.DATABASE_PATH || path.resolve(process.cwd(), 'data', 'pi-trade-connect.db');
}

export function getDb(customPath?: string): Database.Database {
  if (customPath) {
    return openConfiguredDatabase(customPath);
  }
  if (!dbInstance) {
    dbInstance = openConfiguredDatabase(getDatabasePath());
  }
  return dbInstance;
}

export function openConfiguredDatabase(dbPath: string): Database.Database {
  if (dbPath !== ':memory:') {
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  return db;
}

export function closeDb(): void {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }
}
