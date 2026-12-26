export interface ActiveSessionItem {
  id: string;
  ipAddress: string;
  userAgent: string;
  expiresAt: string;
  createdAt: string;
  isCurrent: boolean;
}

export interface WebAuthnCredentialItem {
  id: string;
  credentialId: string;
  deviceLabel: string;
  deviceType: string;
  backedUp: boolean;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface AuditLogEntry {
  id: string;
  actor_user_id: string | null;
  actor_role: string | null;
  action: string;
  entity_type: string;
  entity_id: string;
  nature_of_change?: string;
  prev_hash?: string;
  entry_hash?: string;
  ip_address: string | null;
  created_at: string;
}

export interface ChainVerificationResult {
  valid: boolean;
  totalEntries: number;
  verifiedEntries: number;
  brokenEntryId: string | null;
  brokenReason?: string | null;
  expectedPrevHash?: string | null;
  actualPrevHash?: string | null;
}

export function downloadAuditCsv(filename: string, rows: AuditLogEntry[]) {
  const esc = (v: unknown) => {
    const raw = String(v ?? '');
    const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
    return `"${safe.replace(/"/g, '""')}"`;
  };
  const header = [
    'Timestamp',
    'UserID',
    'ActorRole',
    'IPAddress',
    'Action',
    'EntityType',
    'EntityID',
    'NatureOfChange',
    'PrevHash',
    'EntryHash',
  ];
  const lines = [
    header.map(esc).join(','),
    ...rows.map((r) =>
      [
        r.created_at,
        r.actor_user_id || 'SYSTEM',
        r.actor_role || 'SYSTEM',
        r.ip_address || '',
        r.action,
        r.entity_type,
        r.entity_id,
        r.nature_of_change || '',
        r.prev_hash || '',
        r.entry_hash || '',
      ]
        .map(esc)
        .join(',')
    ),
  ];
  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
