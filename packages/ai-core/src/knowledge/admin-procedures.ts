import type { KnowledgeArticle } from './types.ts';

export const ADMIN_PROCEDURES_ARTICLES: KnowledgeArticle[] = [
  {
    id: 'admin-ops',
    category: 'admin_procedures',
    categoryLabel: 'Administrative Procedures',
    title: 'Merchant KYB Review, Dispute Arbitration, Compliance & Audit Chain Verification',
    sourceDoc: 'docs/ADMIN_GUIDE.md / apps/worker/src/routes/admin.ts',
    audience: ['ADMIN'],
    keywords: ['admin', 'super_admin', 'kyb', 'approve', 'suspend', 'dispute', 'arbitration', 'audit log', 'sha-256', 'hash chain', 'config-status'],
    summary: 'Standard operating procedures for administrators governing KYB, disputes, safety flags, and audit integrity.',
    content: [
      'Access Restriction: /admin and /api/v1/admin/* require authenticated role ADMIN or SUPER_ADMIN.',
      'Merchant KYB Queue: Admins review submitted document references and mark merchants VERIFIED, REJECTED, or SUSPENDED (suspended accounts immediately block storefront checkouts and API keys).',
      'Dispute Arbitration: Inspect shopper evidence and merchant response, enter minimum 5-character arbitration notes, and mark UNDER_ADMIN_REVIEW, RESOLVED_BUYER, RESOLVED_MERCHANT, or CLOSED.',
      'System Compliance & Audit Chain: Switching pi_network_mode or safety booleans requires an audit reason and double confirmation. The Immutable Platform Audit Trail (/api/v1/admin/audit-logs) verifies every chained SHA-256 entry_hash sequentially and exports signed-off CSV records.',
    ].join('\n'),
  },
];
