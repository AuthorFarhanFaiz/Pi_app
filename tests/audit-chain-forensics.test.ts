import { describe, expect, it } from 'vitest';
import { analyze, hashRow, type AuditRow } from '../scripts/audit-chain-forensics';

const GENESIS = 'GENESIS_0000000000000000';

function makeRow(id: string, prevHash: string): AuditRow {
  const row: AuditRow = {
    id,
    actor_user_id: null,
    actor_role: null,
    action: 'TEST_EVENT',
    entity_type: 'test',
    entity_id: id,
    metadata_json: '{}',
    nature_of_change: null,
    prev_hash: prevHash,
    entry_hash: null,
    ip_address: null,
    created_at: '2026-12-26 00:00:00',
  };
  row.entry_hash = hashRow(row);
  return row;
}

describe('graph-aware audit forensics', () => {
  it('recognizes a valid linear chain independent of row ordering', () => {
    const first = makeRow('first', GENESIS);
    const second = makeRow('second', first.entry_hash!);
    const third = makeRow('third', second.entry_hash!);

    const report = analyze([second, first, third]);

    expect(report.payloadHashValidCount).toBe(3);
    expect(report.genesisReachableEntries).toBe(3);
    expect(report.disconnectedEntryCount).toBe(0);
    expect(report.forkCount).toBe(0);
    expect(report.graphIntegrityValid).toBe(true);
    expect(report.linearChainValid).toBe(true);
  });

  it('retains both valid branches and reports a fork without row-order false positives', () => {
    const root = makeRow('root', GENESIS);
    const branchA = makeRow('branch-a', root.entry_hash!);
    const branchB = makeRow('branch-b', root.entry_hash!);
    const leafA = makeRow('leaf-a', branchA.entry_hash!);
    const leafB = makeRow('leaf-b', branchB.entry_hash!);

    const report = analyze([root, branchA, branchB, leafA, leafB]);

    expect(report.payloadHashValidCount).toBe(5);
    expect(report.genesisReachableEntries).toBe(5);
    expect(report.forkCount).toBe(1);
    expect(report.reachableTipCount).toBe(2);
    expect(report.graphIntegrityValid).toBe(true);
    expect(report.linearChainValid).toBe(false);
    expect(report.entryDiagnostics.every((entry) => entry.chainStatus !== 'PREV_HASH_MISMATCH')).toBe(true);
  });

  it('distinguishes invalid payload hashes and missing parent references', () => {
    const orphan = makeRow('orphan', 'f'.repeat(64));
    const tampered = makeRow('tampered', GENESIS);
    tampered.action = 'CHANGED_AFTER_HASH';

    const report = analyze([orphan, tampered]);

    expect(report.payloadHashValidCount).toBe(1);
    expect(report.payloadHashInvalidCount).toBe(1);
    expect(report.missingParentReferenceCount).toBe(1);
    expect(report.disconnectedEntryCount).toBe(1);
    expect(report.graphIntegrityValid).toBe(false);
  });
});
