export type KnowledgeCategoryId =
  | 'platform_docs'
  | 'buyer_guide'
  | 'merchant_guide'
  | 'products_categories'
  | 'order_workflows'
  | 'payment_workflows'
  | 'pi_network'
  | 'security_policies'
  | 'faq'
  | 'admin_procedures';

export interface KnowledgeArticle {
  id: string;
  category: KnowledgeCategoryId;
  categoryLabel: string;
  title: string;
  sourceDoc: string;
  audience: Array<'GUEST' | 'BUYER' | 'MERCHANT' | 'ADMIN'>;
  keywords: string[];
  summary: string;
  content: string;
}

export const KNOWLEDGE_CATEGORIES: Array<{
  id: KnowledgeCategoryId;
  label: string;
  description: string;
}> = [
  {
    id: 'platform_docs',
    label: 'Platform Documentation',
    description: 'Overview, navigation, Privacy Mode, idle logout, and Cloudflare edge architecture.',
  },
  {
    id: 'buyer_guide',
    label: 'Buyer Guide',
    description: 'Browsing offerings, custom purchase requests, checkout, receipts, refunds, disputes, and reviews.',
  },
  {
    id: 'merchant_guide',
    label: 'Merchant Guide',
    description: 'Onboarding, mandatory 2FA, publishing products/services, quotes, WooCommerce, and webhooks.',
  },
  {
    id: 'products_categories',
    label: 'Products & Categories',
    description: 'Catalog categories, product vs service fields, subscription plans, and fee tiers.',
  },
  {
    id: 'order_workflows',
    label: 'Order Workflows',
    description: 'Order lifecycle states, buyer request matching, seller quotes, and fulfillment.',
  },
  {
    id: 'payment_workflows',
    label: 'Payment Workflows',
    description: '3-phase server-verified Pi payment flow, stroops math, reconciliation, and idempotency.',
  },
  {
    id: 'pi_network',
    label: 'Pi Network Integration',
    description: 'Testnet Sandbox vs Testnet Live vs Mainnet rules, validation keys, and safety limits.',
  },
  {
    id: 'security_policies',
    label: 'Security Policies',
    description: 'PBKDF2 hashing, AES-256-GCM encryption, WebAuthn biometric step-up, CSRF, and RBAC.',
  },
  {
    id: 'faq',
    label: 'Frequently Asked Questions',
    description: 'Quick verified answers to common shopper, seller, and developer questions.',
  },
  {
    id: 'admin_procedures',
    label: 'Administrative Procedures',
    description: 'KYB merchant review, dispute arbitration, compliance flags, and SHA-256 audit verification.',
  },
];
