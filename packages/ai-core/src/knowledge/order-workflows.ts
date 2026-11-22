import type { KnowledgeArticle } from './types.ts';

export const ORDER_WORKFLOWS_ARTICLES: KnowledgeArticle[] = [
  {
    id: 'order-lifecycle',
    category: 'order_workflows',
    categoryLabel: 'Order Workflows',
    title: 'Order Lifecycle States & Fulfillment Rules',
    sourceDoc: 'packages/payment-core/src/state-machine.ts / apps/worker/src/routes/commerce.ts',
    audience: ['BUYER', 'MERCHANT', 'ADMIN'],
    keywords: ['order', 'status', 'awaiting_checkout', 'paid', 'fulfilled', 'cancelled', 'refunded', 'disputed', 'fulfill'],
    summary: 'Explanation of every order status from creation through verified fulfillment or refund.',
    content: [
      'Orders follow strict server-validated state transitions: AWAITING_CHECKOUT -> PAID -> FULFILLED (or CANCELLED before payment, DISPUTED during arbitration, or REFUNDED when approved).',
      'External store orders (WooCommerce / REST API via Bearer key) create EXTERNAL_CART orders tied to an externalOrderId and merchant storeId.',
      'An order is NEVER marked PAID until the backend /api/v1/payments/complete endpoint verifies completion with Pi Platform API v2 (or authorized testnet_sandbox mode).',
      'Once PAID, merchants fulfill the order from Merchant Portal -> Orders & Disputes, moving status to FULFILLED.',
    ].join('\n'),
  },
  {
    id: 'order-matching-offers',
    category: 'order_workflows',
    categoryLabel: 'Order Workflows',
    title: 'Buyer-Seller Matching & Offer Acceptance Flow',
    sourceDoc: 'packages/matching-engine/src/matcher.ts',
    audience: ['BUYER', 'MERCHANT'],
    keywords: ['matching', 'request', 'offer', 'quote', 'accept', 'budget', 'region'],
    summary: 'How purchase requests match verified inventory and convert accepted quotes into orders.',
    content: [
      'Shoppers post a Buyer Purchase Request with title, category, quantity, target budget in Pi, and preferred delivery region.',
      'The matching engine compares requests against active, in-stock listings without inventing synthetic offers.',
      'Merchants send binding quotes (/api/v1/commerce/seller-offers) referencing an active listing. When the buyer accepts the offer, the server atomically generates an order at the agreed quote price and opens checkout.',
    ].join('\n'),
  },
];
