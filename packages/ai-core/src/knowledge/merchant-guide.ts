import type { KnowledgeArticle } from './types.ts';

export const MERCHANT_GUIDE_ARTICLES: KnowledgeArticle[] = [
  {
    id: 'merch-onboarding-2fa',
    category: 'merchant_guide',
    categoryLabel: 'Merchant Guide',
    title: 'Merchant Account Setup, Mandatory 2FA & Readiness Checklist',
    sourceDoc: 'docs/MERCHANT_GUIDE.md',
    audience: ['GUEST', 'MERCHANT'],
    keywords: ['merchant', 'register', 'sell', '2fa', 'totp', 'authenticator', 'checklist', 'kyb', 'verify'],
    summary: 'Step-by-step merchant registration, mandatory authenticator 2FA setup, and 5-step readiness.',
    content: [
      '1. Register at /register using the "Sell on Pi" option and enter your business name, legal entity type, country, and support email.',
      '2. Sign in to Merchant Portal (/merchant-dashboard). For merchant account protection, completing Two-Factor Authentication (TOTP QR setup) is mandatory before accessing store tools.',
      '3. Follow the 5-step Store Readiness Checklist: Two-Factor Enabled, First Listing Published, Payment Wallet Linked, Storefront or API Ready, and KYB Verification Submitted.',
    ].join('\n'),
  },
  {
    id: 'merch-publish-woo-api',
    category: 'merchant_guide',
    categoryLabel: 'Merchant Guide',
    title: 'Publishing Listings, Quotes, WooCommerce Plugin, Webhooks & Invoices',
    sourceDoc: 'docs/MERCHANT_GUIDE.md',
    audience: ['MERCHANT'],
    keywords: ['publish', 'product', 'service', 'woocommerce', 'plugin', 'api key', 'webhook', 'hmac', 'invoice', 'recurring', 'quote'],
    summary: 'How merchants publish catalog listings, answer buyer requests, connect WooCommerce, and automate billing.',
    content: [
      'Catalog Publisher: Add Physical/Digital Products or B2B/Freelance Services from the Products & Services section, specifying live categories, Pi pricing, discount percentage, stock/unit, and delivery regions.',
      'Buyer Quotes: Signed-in merchants see an inline "Send Quote" button on open shopper Purchase Requests (/marketplace?tab=matching).',
      'WooCommerce (/woocommerce): Install PI-TRADE-CONNECT-WOOCOMMERCE-PLUGIN.zip (HPOS & Checkout Blocks compatible) with a registered storefront URL and Bearer API key (ptc_...).',
      'Webhooks & Billing: Configure HMAC-SHA256 webhook URLs with one-click test delivery, create recurring billing plans (WEEKLY/MONTHLY/QUARTERLY/YEARLY), and send itemized Pi invoices.',
    ].join('\n'),
  },
];
