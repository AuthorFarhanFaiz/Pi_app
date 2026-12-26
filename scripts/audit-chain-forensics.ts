import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';

type AuditRow = {
  id: string;
  actor_user_id: string | null;
  actor_role: string | null;
  action: string;
  entity_type: string;
  entity_id: string;
  metadata_json: string;
  nature_of_change: string | null;
  prev_hash: string | null;
  entry_hash: string | null;
  ip_address: string | null;
  created_at: string;
};

const GENESIS = 'GENESIS_0000000000000000';

function hashRow(row: AuditRow): string {
  const payload = [
    row.prev_hash ?? '',
    row.id,
    row.actor_user_id ?? '',
    row.actor_role ?? '',
    row.action,
    row.entity_type,
    row.entity_id,
    row.metadata_json,
    row.nature_of_change ?? '',
    row.ip_address ?? '',
    row.created_at,
  ].join('|');
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

function analyze(rows: AuditRow[]) {
  let expectedPrevHash = GENESIS;
  let verifiedEntries = 0;
  let firstBreak: Record<string, unknown> | null = null;
  const hashOwners = new Map<string, string[]>();
  const childrenByPrevHash = new Map<string, string[]>();

  for (const row of rows) {
    if (row.entry_hash) {
      const owners = hashOwners.get(row.entry_hash) ?? [];
      owners.push(row.id);
      hashOwners.set(row.entry_hash, owners);
    }
    const children = childrenByPrevHash.get(row.prev_hash ?? '') ?? [];
    children.push(row.id);
    childrenByPrevHash.set(row.prev_hash ?? '', children);

    let reason: string | null = null;
    if (!row.entry_hash) reason = 'MISSING_ENTRY_HASH';
    else if (!/^[a-f0-9]{64}$/i.test(row.entry_hash)) reason = 'INVALID_ENTRY_HASH_FORMAT';
    else if (row.prev_hash !== expectedPrevHash) reason = 'PREV_HASH_MISMATCH';
    else if (hashRow(row) !== row.entry_hash) reason = 'ENTRY_HASH_MISMATCH';

    if (reason) {
      if (!firstBreak) {
        firstBreak = {
          rowId: row.id,
          reason,
          rowNumber: rows.indexOf(row) + 1,
          expectedPrevHash,
          actualPrevHash: row.prev_hash,
        };
      }
      // Continue structural analysis, but do not pretend the linear chain recovered.
    } else {
      expectedPrevHash = row.entry_hash!;
      verifiedEntries += 1;
    }
  }

  const forks = [...childrenByPrevHash.entries()]
    .filter(([, ids]) => ids.length > 1)
    .map(([prevHash, childIds]) => ({ prevHash, childIds }));
  const missingParents = [...childrenByPrevHash.entries()]
    .filter(([prevHash]) => prevHash !== GENESIS && !hashOwners.has(prevHash))
    .map(([prevHash, childIds]) => ({ prevHash, childIds }));
  const duplicateHashes = [...hashOwners.entries()]
    .filter(([, ids]) => ids.length > 1)
    .map(([entryHash, rowIds]) => ({ entryHash, rowIds }));

  return {
    readOnly: true,
    totalEntries: rows.length,
    verifiedLinearEntries: verifiedEntries,
    linearChainValid: firstBreak === null,
    firstBreak,
    forkCount: forks.length,
    forks,
    missingParentReferenceCount: missingParents.length,
    missingParents,
    duplicateHashCount: duplicateHashes.length,
    duplicateHashes,
    note: 'Forensic report only. No audit row is modified, deleted, re-hashed, or repaired.',
  };
}

function main() {
  const input = process.argv[2];
  if (!input) throw new Error('Usage: npm run audit:forensics -- <backup.db|d1-export.sql>');
  const absolute = path.resolve(input);
  if (!fs.existsSync(absolute)) throw new Error('Input backup file does not exist.');
  const isSqlDump = absolute.toLowerCase().endsWith('.sql');
  const db = isSqlDump
    ? new Database(':memory:')
    : new Database(absolute, { readonly: true, fileMustExist: true });

  try {
    if (isSqlDump) db.exec(fs.readFileSync(absolute, 'utf8'));
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'audit_logs'").get();
    if (!table) throw new Error('Backup does not contain audit_logs.');
    const rows = db.prepare(
      `SELECT id, actor_user_id, actor_role, action, entity_type, entity_id,
              metadata_json, nature_of_change, prev_hash, entry_hash, ip_address, created_at
       FROM audit_logs ORDER BY rowid ASC`
    ).all() as AuditRow[];
    process.stdout.write(JSON.stringify(analyze(rows), null, 2) + '\\n');
  } finally {
    db.close();
  }
}

main();
