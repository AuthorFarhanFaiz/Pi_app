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
  const hashOwners = new Map<string, number[]>();
  const childrenByPrevHash = new Map<string, number[]>();

  rows.forEach((row, index) => {
    if (row.entry_hash) {
      const owners = hashOwners.get(row.entry_hash) ?? [];
      owners.push(index + 1);
      hashOwners.set(row.entry_hash, owners);
    }
    const children = childrenByPrevHash.get(row.prev_hash ?? '') ?? [];
    children.push(index + 1);
    childrenByPrevHash.set(row.prev_hash ?? '', children);
  });

  let expectedPrevHash = GENESIS;
  let verifiedLinearEntries = 0;
  let firstBreak: Record<string, unknown> | null = null;
  let payloadHashValidCount = 0;

  const entryDiagnostics = rows.map((row, index) => {
    const calculatedHash = row.entry_hash ? hashRow(row) : null;
    const payloadHashValid = Boolean(
      row.entry_hash &&
      /^[a-f0-9]{64}$/i.test(row.entry_hash) &&
      calculatedHash === row.entry_hash
    );
    if (payloadHashValid) payloadHashValidCount += 1;

    let chainReason: string | null = null;
    if (!row.entry_hash) chainReason = 'MISSING_ENTRY_HASH';
    else if (!/^[a-f0-9]{64}$/i.test(row.entry_hash)) chainReason = 'INVALID_ENTRY_HASH_FORMAT';
    else if (row.prev_hash !== expectedPrevHash) chainReason = 'PREV_HASH_MISMATCH';
    else if (!payloadHashValid) chainReason = 'ENTRY_HASH_MISMATCH';

    if (chainReason && !firstBreak) {
      firstBreak = {
        rowId: row.id,
        reason: chainReason,
        rowNumber: index + 1,
        expectedPrevHash,
        actualPrevHash: row.prev_hash,
      };
    } else if (!chainReason) {
      expectedPrevHash = row.entry_hash!;
      verifiedLinearEntries += 1;
    }

    return {
      rowNumber: index + 1,
      id: row.id,
      action: row.action,
      entityType: row.entity_type,
      entityId: row.entity_id,
      createdAt: row.created_at,
      prevHash: row.prev_hash,
      entryHash: row.entry_hash,
      payloadHashValid,
      parentHashOwnerRows: row.prev_hash
        ? (hashOwners.get(row.prev_hash) ?? [])
        : [],
      chainReason,
    };
  });

  const forks = [...childrenByPrevHash.entries()]
    .filter(([, rowNumbers]) => rowNumbers.length > 1)
    .map(([prevHash, rowNumbers]) => ({
      prevHash,
      childRows: rowNumbers.map((rowNumber) => ({
        rowNumber,
        id: rows[rowNumber - 1].id,
        action: rows[rowNumber - 1].action,
        entityType: rows[rowNumber - 1].entity_type,
        createdAt: rows[rowNumber - 1].created_at,
      })),
    }));

  const missingParents = [...childrenByPrevHash.entries()]
    .filter(([prevHash]) => prevHash !== GENESIS && !hashOwners.has(prevHash))
    .map(([prevHash, rowNumbers]) => ({ prevHash, childRows: rowNumbers }));

  const duplicateHashes = [...hashOwners.entries()]
    .filter(([, rowNumbers]) => rowNumbers.length > 1)
    .map(([entryHash, rowNumbers]) => ({ entryHash, ownerRows: rowNumbers }));

  return {
    readOnly: true,
    totalEntries: rows.length,
    payloadHashValidCount,
    payloadHashInvalidCount: rows.length - payloadHashValidCount,
    verifiedLinearEntries,
    linearChainValid: firstBreak === null,
    firstBreak,
    forkCount: forks.length,
    forks,
    missingParentReferenceCount: missingParents.length,
    missingParents,
    duplicateHashCount: duplicateHashes.length,
    duplicateHashes,
    entryDiagnostics,
    note: 'Forensic report only. No audit row is modified, deleted, re-hashed, or repaired. Row diagnostics omit actor identities, IP addresses, and metadata contents.',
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
