import type { KnowledgeArticle } from './types.ts';

export const BUYER_GUIDE_ARTICLES: KnowledgeArticle[] = [
  {
    id: 'buyer-browse-buy',
    category: 'buyer_guide',
    categoryLabel: 'Buyer Guide',
    title: 'Finding Products & Starting Checkout',
    sourceDoc: 'docs/BUYER_GUIDE.md',
    audience: ['GUEST', 'BUYER', 'MERCHANT'],
    keywords: ['shop', 'buy', 'browse', 'marketplace', 'filter', 'category', 'inspect', 'checkout', 'quantity'],
    summary: 'How shoppers search, filter by type/category, inspect seller details, and pay with Pi.',
    content: [
      '1. Visit Marketplace (/marketplace) or Explore (/explore) and filter by Category, Item Type (Products or Services), keyword search, or Price sort.',
      '2. Click Inspect on any item card to check seller verification status, supported delivery/service regions, available stock or billing unit, and choose quantity.',
      '3. Click Order & Pay with Pi to enter /checkout, review the itemized subtotal/fee/discount breakdown, and authorize payment using Pi Browser (or Testnet Sandbox controls when sandbox mode is active).',
    ].join('\n'),
  },
  {
    id: 'buyer-requests-orders-reviews',
    category: 'buyer_guide',
    categoryLabel: 'Buyer Guide',
    title: 'Custom Purchase Requests, Receipts, Refunds, Disputes & Reviews',
    sourceDoc: 'docs/BUYER_GUIDE.md',
    audience: ['GUEST', 'BUYER'],
    keywords: ['purchase request', 'quote', 'offer', 'receipt', 'csv', 'pdf', 'refund', 'dispute', 'review', 'rating', 'qr', 'favorite'],
    summary: 'Post purchase requests, export CSV/PDF receipts, scan QR links, open disputes/refunds, and review orders.',
    content: [
      'Custom Purchase Requests (/marketplace?tab=matching): Post what you need and your budget in Pi. Verified sellers submit quotes that you can accept directly into checkout.',
      'Orders & Wallet (/transactions): Switch across Transactions, Disputes, Saved Sellers, and Invoices. Export CSV or PDF receipts by date range, scan Pi pay QR codes, save private order notes, and bookmark favorite sellers.',
      'Refunds, Disputes & Reviews: Paid/fulfilled orders support Refund Requests, Dispute submission with evidence description, and verified 1–5 star buyer reviews (one review per completed paid/fulfilled order).',
    ].join('\n'),
  },
];
