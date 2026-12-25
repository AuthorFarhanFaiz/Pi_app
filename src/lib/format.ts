/**
 * Locale-aware formatting & plain-English status normalization utilities.
 * Designed for international readiness and clean future i18n key extraction.
 */

export function formatPi(value: string | number | null | undefined, maximumFractionDigits = 4): string {
  const num = typeof value === 'number' ? value : Number(value ?? 0);
  if (!Number.isFinite(num)) return '0.00 Pi';

  const minDigits = 2;
  const maxDigits = Math.max(minDigits, Math.min(7, maximumFractionDigits));
  try {
    const formatted = new Intl.NumberFormat(undefined, {
      minimumFractionDigits: minDigits,
      maximumFractionDigits: maxDigits,
    }).format(num);
    return `${formatted} Pi`;
  } catch {
    return `${num.toFixed(minDigits)} Pi`;
  }
}

export function formatInteger(value: string | number | null | undefined): string {
  const num = typeof value === 'number' ? value : Number(value ?? 0);
  if (!Number.isFinite(num)) return '0';
  try {
    return new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(Math.trunc(num));
  } catch {
    return String(Math.trunc(num));
  }
}

export function formatShortDate(isoValue: unknown): string {
  if (!isoValue) return '—';
  const raw = String(isoValue).trim();
  const parsed = new Date(raw.includes('T') || raw.endsWith('Z') ? raw : `${raw.replace(' ', 'T')}Z`);
  if (Number.isNaN(parsed.getTime())) {
    return raw.slice(0, 10) || '—';
  }
  try {
    return new Intl.DateTimeFormat(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    }).format(parsed);
  } catch {
    return raw.slice(0, 10);
  }
}

export function formatDateTime(isoValue: unknown): string {
  if (!isoValue) return '—';
  const raw = String(isoValue).trim();
  const parsed = new Date(raw.includes('T') || raw.endsWith('Z') ? raw : `${raw.replace(' ', 'T')}Z`);
  if (Number.isNaN(parsed.getTime())) {
    return raw.slice(0, 19).replace('T', ' ') || '—';
  }
  try {
    return new Intl.DateTimeFormat(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(parsed);
  } catch {
    return raw.slice(0, 16).replace('T', ' ');
  }
}

const STATUS_LABELS: Record<string, string> = {
  COMPLETED: 'Completed',
  PAID: 'Paid',
  FULFILLED: 'Fulfilled',
  PENDING: 'Pending Verification',
  CREATED: 'Created',
  APPROVED: 'Approved (Awaiting Settlement)',
  AWAITING_CHECKOUT: 'Ready to Pay',
  UNPAID: 'Awaiting Payment',
  FAILED: 'Failed',
  CANCELLED: 'Cancelled',
  EXPIRED: 'Expired',
  DISPUTED: 'Under Dispute',
  REFUND_PENDING: 'Refund Requested',
  REFUNDED: 'Refunded',
  VERIFIED: 'Verified Business',
  UNVERIFIED: 'Unverified',
  PENDING_REVIEW: 'In Review',
  REJECTED: 'Declined',
  SUSPENDED: 'Suspended',
  OPEN: 'Open',
  UNDER_ADMIN_REVIEW: 'Under Admin Review',
  RESOLVED_BUYER: 'Resolved (Buyer)',
  RESOLVED_MERCHANT: 'Resolved (Merchant)',
  CLOSED: 'Closed',
  ACTIVE: 'Active',
  PAUSED: 'Paused',
  REVOKED: 'Revoked',
  DELIVERED: 'Delivered',
  MATCHED: 'Matched',
  ACCEPTED: 'Accepted',
};

export function humanizeStatus(status: unknown): string {
  const key = String(status || '').trim().toUpperCase();
  if (!key) return 'Unknown';
  return STATUS_LABELS[key] || key.replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
}

export function humanizeRole(role: unknown): string {
  switch (String(role || '').toUpperCase()) {
    case 'BUYER':
      return 'Shopper';
    case 'MERCHANT':
      return 'Merchant';
    case 'ADMIN':
      return 'Administrator';
    case 'SUPER_ADMIN':
      return 'Super Admin';
    default:
      return 'Member';
  }
}

export function humanizeNetworkMode(mode: unknown): string {
  switch (String(mode || '').toLowerCase()) {
    case 'testnet_sandbox':
      return 'Pi Testnet (Safe Sandbox)';
    case 'testnet_live':
      return 'Pi Testnet (Live Portal)';
    case 'mainnet':
      return 'Pi Mainnet (Production)';
    default:
      return String(mode || 'Pi Network');
  }
}
