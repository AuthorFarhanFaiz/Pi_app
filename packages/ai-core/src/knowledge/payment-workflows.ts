import type { KnowledgeArticle } from './types.ts';

export const PAYMENT_WORKFLOWS_ARTICLES: KnowledgeArticle[] = [
  {
    id: 'pay-3phase',
    category: 'payment_workflows',
    categoryLabel: 'Payment Workflows',
    title: '3-Phase Server-Verified Pi Payment Lifecycle',
    sourceDoc: 'docs/PAYMENT_FLOW.md / apps/worker/src/routes/payments.ts',
    audience: ['GUEST', 'BUYER', 'MERCHANT', 'ADMIN'],
    keywords: ['payment', '3-phase', 'create', 'approve', 'complete', 'cancel', 'reconcile', 'txid', 'stroops', 'decimal'],
    summary: 'Exact flow of Create -> Approve -> Complete, stroops precision, and stalled payment reconciliation.',
    content: [
      'Phase 1 (Create): Frontend or Pi SDK creates a Pi payment ID and registers /api/v1/payments/create (PENDING). Server checks single-transaction caps, high-value gates, risk score, and WebAuthn step-up (>= 100 Pi).',
      'Phase 2 (Approve): /api/v1/payments/approve verifies the payment amount and direction against the order on Pi Platform API v2, calling Pi /approve and moving payment to APPROVED.',
      'Phase 3 (Complete): After on-chain wallet submission produces txid, /api/v1/payments/complete verifies txid, commits exact integer stroops (1 Pi = 10,000,000 stroops using decimal.js), marks order PAID, records commission ledger, and queues merchant webhooks idempotently.',
      'Reconciliation: Stalled or interrupted payments can be checked with /api/v1/payments/:piPaymentId/reconcile; expired PENDING payments are cleaned automatically by Cloudflare Cron every 15 minutes.',
    ].join('\n'),
  },
];
