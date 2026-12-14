import type { KnowledgeArticle } from './types.ts';

export const FAQ_ARTICLES: KnowledgeArticle[] = [
  {
    id: 'faq-general',
    category: 'faq',
    categoryLabel: 'Frequently Asked Questions',
    title: 'Common Questions from Shoppers, Sellers & Developers',
    sourceDoc: 'docs/TROUBLESHOOTING.md / src/pages/HomeAndInfoPages.tsx',
    audience: ['GUEST', 'BUYER', 'MERCHANT', 'ADMIN'],
    keywords: ['faq', 'question', 'why', 'help', 'cannot', 'failed', 'error', 'mainnet', 'woocommerce', 'free'],
    summary: 'Quick answers about Testnet mode, merchant 2FA, WooCommerce setup, and read-only AI boundaries.',
    content: [
      'Q: Is Mainnet real Pi trading live right now? A: No. This deployment runs in Pi Network Testnet Live mode (PI_NETWORK_MODE=testnet_live, Pi SDK sandbox: true) with custodial A2U payouts and high-value gates disabled until Business KYB and Mainnet app review complete.',
      'Q: Why does the Merchant Portal ask for a 6-digit authenticator code? A: All merchant accounts must enable TOTP Two-Factor Authentication before managing storefronts, API keys, or orders.',
      'Q: Can TRADE CONNECT AI place an order, send a refund, or transfer Pi for me? A: No. By design, TRADE CONNECT AI is strictly read-only — it explains workflows and helps you navigate to the right button, where you explicitly confirm every action yourself.',
      'Q: How do I test WooCommerce without real Pi? A: Connect your WooCommerce plugin (PI-TRADE-CONNECT-WOOCOMMERCE-PLUGIN.zip) using a TESTNET API key while PI_NETWORK_MODE is testnet_sandbox or testnet_live.',
    ].join('\n'),
  },
];
