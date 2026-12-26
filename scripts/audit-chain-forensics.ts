import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';

export type AuditRow = {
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

export function hashRow(row: AuditRow): string {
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

export function analyze(rows: AuditRow[]) {
  const hashOwners = new Map<string, number[]>();
  const childrenByPrevHash = new Map<string, number[]>();
  const payloadValidity = rows.map((row, index) => {
    const valid = Boolean(
      row.entry_hash &&
      /^[a-f0-9]{64}$/i.test(row.entry_hash) &&
      hashRow(row) === row.entry_hash
    );
    if (row.entry_hash) {
      const owners = hashOwners.get(row.entry_hash) ?? [];
      owners.push(index + 1);
      hashOwners.set(row.entry_hash, owners);
    }
    const children = childrenByPrevHash.get(row.prev_hash ?? '') ?? [];
    children.push(index + 1);
    childrenByPrevHash.set(row.prev_hash ?? '', children);
    return valid;
  });

  const missingParents = [...childrenByPrevHash.entries()]
    .filter(([prevHash]) => prevHash !== GENESIS && !hashOwners.has(prevHash))
    .map(([prevHash, rowNumbers]) => ({ prevHash, childRows: rowNumbers }));

  // Traverse by hash links, never by rowid order. Every child of a fork is
  // retained; no branch is silently selected as the canonical history.
  const reachable = new Set<number>();
  const visitedHashes = new Set<string>();
  const queue = rows
    .map((row, index) => ({ row, rowNumber: index + 1 }))
    .filter(({ row }) => row.prev_hash === GENESIS);

  while (queue.length) {
    const current = queue.shift()!;
    const row = current.row;
    if (!row.entry_hash || visitedHashes.has(row.entry_hash)) continue;
    visitedHashes.add(row.entry_hash);
    reachable.add(current.rowNumber);
    for (const childRowNumber of childrenByPrevHash.get(row.entry_hash) ?? []) {
      queue.push({ row: rows[childRowNumber - 1], rowNumber: childRowNumber });
    }
  }

  const forks = [...childrenByPrevHash.entries()]
    .filter(([, childRows]) => childRows.length > 1)
    .map(([prevHash, childRows]) => ({
      prevHash,
      childRows: childRows.map((rowNumber) => ({
        rowNumber,
        id: rows[rowNumber - 1].id,
        action: rows[rowNumber - 1].action,
        entityType: rows[rowNumber - 1].entity_type,
        createdAt: rows[rowNumber - 1].created_at,
      })),
    }));

  const duplicateHashes = [...hashOwners.entries()]
    .filter(([, rowNumbers]) => rowNumbers.length > 1)
    .map(([entryHash, ownerRows]) => ({ entryHash, ownerRows }));

  const entryDiagnostics = rows.map((row, index) => {
    const payloadHashValid = payloadValidity[index];
    const parentHashOwnerRows = row.prev_hash
      ? (hashOwners.get(row.prev_hash) ?? [])
      : [];
    let status: string;
    if (!row.entry_hash) status = 'MISSING_ENTRY_HASH';
    else if (!/^[a-f0-9]{64}$/i.test(row.entry_hash)) status = 'INVALID_ENTRY_HASH_FORMAT';
    else if (!payloadHashValid) status = 'ENTRY_HASH_MISMATCH';
    else if (row.prev_hash === GENESIS) status = 'GENESIS_ROOT';
    else if (parentHashOwnerRows.length === 0) status = 'MISSING_PARENT';
    else if (!reachable.has(index + 1)) status = 'NOT_GENESIS_REACHABLE';
    else if ((childrenByPrevHash.get(row.entry_hash) ?? []).length > 1) status = 'FORK_POINT';
    else status = 'LINKED';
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
      parentHashOwnerRows,
      graphReachableFromGenesis: reachable.has(index + 1),
      chainStatus: status,
    };
  });

  const reachableTips = rows
    .map((row, index) => ({ row, rowNumber: index + 1 }))
    .filter(({ row, rowNumber }) =>
      reachable.has(rowNumber) &&
      Boolean(row.entry_hash) &&
      (childrenByPrevHash.get(row.entry_hash!) ?? []).length === 0
    )
    .map(({ row, rowNumber }) => ({
      rowNumber,
      id: row.id,
      entryHash: row.entry_hash,
      action: row.action,
      createdAt: row.created_at,
    }));

  const payloadHashValidCount = payloadValidity.filter(Boolean).length;
  const reachableEntryCount = reachable.size;
  const disconnectedEntryCount = rows.length - reachableEntryCount;
  const graphIntegrityValid =
    payloadHashValidCount === rows.length &&
    disconnectedEntryCount === 0 &&
    missingParents.length === 0 &&
    duplicateHashes.length === 0;

  return {
    readOnly: true,
    totalEntries: rows.length,
    payloadHashValidCount,
    payloadHashInvalidCount: rows.length - payloadHashValidCount,
    genesisReachableEntries: reachableEntryCount,
    disconnectedEntryCount,
    graphIntegrityValid,
    linearChainValid: graphIntegrityValid && forks.length === 0 && reachableTips.length <= 1,
    forkCount: forks.length,
    forks,
    reachableTipCount: reachableTips.length,
    reachableTips,
    missingParentReferenceCount: missingParents.length,
    missingParents,
    duplicateHashCount: duplicateHashes.length,
    duplicateHashes,
    entryDiagnostics,
    note: 'Graph-aware, read-only forensic report. Row order is not treated as canonical. All branches are retained; no audit row is modified, deleted, re-hashed, or repaired. Diagnostics omit actor identities, IP addresses, and metadata contents.',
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

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  main();
}
