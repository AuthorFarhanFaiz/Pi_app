import type { KnowledgeArticle } from './types.ts';

export const PRODUCTS_CATEGORIES_ARTICLES: KnowledgeArticle[] = [
  {
    id: 'cat-structure',
    category: 'products_categories',
    categoryLabel: 'Products & Categories',
    title: 'Marketplace Categories & Listing Types',
    sourceDoc: 'database/d1/migrations/0007_seed_reference_data.sql',
    audience: ['GUEST', 'BUYER', 'MERCHANT', 'ADMIN'],
    keywords: ['category', 'categories', 'electronics', 'software', 'services', 'wholesale', 'booking', 'retail', 'product', 'service'],
    summary: 'The 6 platform categories and how Products and Services differ.',
    content: [
      'Seeded Platform Categories: (1) Electronics & Hardware, (2) Digital Products & Software, (3) B2B & Freelance Services, (4) Wholesale & B2B Supply, (5) Booking & Reservations, (6) Retail & Consumer Goods.',
      'Products have an SKU, quantity_available stock inventory tracked atomically, price in Pi (stored as exact integer stroops), optional discount %, and delivery regions.',
      'Services have an hourly/project/fixed billing unit, rate in Pi, service regions, and merchant verification rating.',
      'Note: TRADE CONNECT PI never seeds fake listings or prices — only active listings published by registered merchants appear.',
    ].join('\n'),
  },
  {
    id: 'cat-plans',
    category: 'products_categories',
    categoryLabel: 'Products & Categories',
    title: 'Merchant Subscription Plans & Commission Tiers',
    sourceDoc: 'packages/shared/src/pi-constants.ts',
    audience: ['GUEST', 'MERCHANT', 'ADMIN'],
    keywords: ['plan', 'pricing', 'commission', 'fee', 'free', 'starter', 'professional', 'enterprise', 'bps'],
    summary: 'Overview of FREE, STARTER, PROFESSIONAL, and ENTERPRISE merchant fee tiers.',
    content: [
      'Merchant tiers control platform commission rates (configured in basis points per tier): FREE, STARTER, PROFESSIONAL, and ENTERPRISE.',
      'Merchants can inspect live plan comparisons and estimate net earnings on /pricing, and switch tiers inside Merchant Portal -> Plan & Billing.',
    ].join('\n'),
  },
];
