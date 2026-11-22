import type { KnowledgeArticle } from './types.ts';

export const PLATFORM_DOCS_ARTICLES: KnowledgeArticle[] = [
  {
    id: 'plat-overview',
    category: 'platform_docs',
    categoryLabel: 'Platform Documentation',
    title: 'What is TRADE CONNECT PI?',
    sourceDoc: 'README.md / docs/USER_GUIDE.md',
    audience: ['GUEST', 'BUYER', 'MERCHANT', 'ADMIN'],
    keywords: ['trade connect pi', 'platform', 'overview', 'cloudflare', 'workers', 'd1', 'architecture'],
    summary: 'Global commerce marketplace and non-custodial Pi payment connector on Cloudflare Workers and D1.',
    content: [
      'TRADE CONNECT PI connects international shoppers, independent merchants, freelancers, and WooCommerce stores using authorized Pi Network payments.',
      'Infrastructure runs on Cloudflare Workers (TypeScript + Hono API), Cloudflare D1 (relational SQL database storing exact integer stroops), and Workers Static Assets for the responsive React interface.',
      'Three core roles exist: Shopper (BUYER), Merchant (MERCHANT), and Administrator (ADMIN / SUPER_ADMIN).',
    ].join('\n'),
  },
  {
    id: 'plat-navigation-privacy',
    category: 'platform_docs',
    categoryLabel: 'Platform Documentation',
    title: 'Navigation, Friendly Routes, Privacy Mode & Idle Safeguard',
    sourceDoc: 'docs/USER_GUIDE.md / src/lib/router.ts',
    audience: ['GUEST', 'BUYER', 'MERCHANT', 'ADMIN'],
    keywords: ['privacy mode', 'blur', 'idle', 'timeout', 'logout', 'navigation', 'mobile', 'routes'],
    summary: 'How to use Privacy Mode masking, mobile bottom navigation, and configurable inactivity logout.',
    content: [
      'Friendly URLs work across the app: /marketplace (or /catalog), /explore (or /categories), /orders (/transactions), /wallet (/transactions/favorites), /business or /sell (/merchant-dashboard), /woocommerce, /developers, /pricing, and /ai.',
      'Privacy Mode (eye toggle in the header or mobile bar) blurs Pi balances, order totals, invoice amounts, and order references when browsing in public.',
      'Signed-in sessions include an Idle Session Safeguard (default 15 minutes with a 60-second warning countdown). Users can adjust their preferred timeout from Account settings.',
    ].join('\n'),
  },
];
