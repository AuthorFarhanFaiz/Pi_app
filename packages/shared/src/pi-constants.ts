import { PaymentStatus, PlanTier, FeeRuleConfig } from './types.ts';

// Pi blockchain (Stellar-derived) uses 7 decimal places: 1 Pi = 10,000,000 stroops
export const STROOPS_PER_PI = 10_000_000;
export const MAX_PI_DECIMALS = 7;

export const OFFICIAL_PI_API_BASE_URL = 'https://api.minepi.com/v2';
export const OFFICIAL_PI_SDK_URL = 'https://sdk.minepi.com/pi-sdk.js';
export const OFFICIAL_PI_OAUTH_AUTHORIZE_URL = 'https://accounts.pinet.com/oauth/authorize';
export const OFFICIAL_PI_OAUTH_SCOPES = 'username wallet_address';

export const ALLOWED_PAYMENT_TRANSITIONS: Record<PaymentStatus, PaymentStatus[]> = {
  [PaymentStatus.PENDING]: [
    PaymentStatus.APPROVED,
    PaymentStatus.FAILED,
    PaymentStatus.CANCELLED,
    PaymentStatus.EXPIRED,
  ],
  [PaymentStatus.APPROVED]: [
    PaymentStatus.COMPLETED,
    PaymentStatus.FAILED,
    PaymentStatus.CANCELLED,
    PaymentStatus.EXPIRED,
  ],
  [PaymentStatus.COMPLETED]: [
    PaymentStatus.REFUND_PENDING,
    PaymentStatus.DISPUTED,
  ],
  [PaymentStatus.FAILED]: [],
  [PaymentStatus.CANCELLED]: [],
  [PaymentStatus.EXPIRED]: [],
  [PaymentStatus.REFUND_PENDING]: [
    PaymentStatus.REFUNDED,
    PaymentStatus.DISPUTED,
    PaymentStatus.COMPLETED,
  ],
  [PaymentStatus.REFUNDED]: [],
  [PaymentStatus.DISPUTED]: [
    PaymentStatus.COMPLETED,
    PaymentStatus.REFUND_PENDING,
    PaymentStatus.REFUNDED,
  ],
};

// Default subscription & illustrative service fee schedules.
// NOTE: Actual production commission collection requires verified Pi Network architecture & compliance.
export const SUBSCRIPTION_PLANS: Record<PlanTier, FeeRuleConfig & {
  name: string;
  audience: string;
  monthlyLimitPi: number | null;
  features: string[];
}> = {
  [PlanTier.FREE]: {
    planTier: PlanTier.FREE,
    name: 'Sandbox & Starter Free',
    audience: 'For individual sellers & Testnet testing',
    feePercentageBps: 150, // 1.50%
    fixedFeeStroops: 0,
    minFeeStroops: 10_000, // 0.001 Pi (microtransaction viable)
    maxFeeStroops: 500_000_000, // 50 Pi cap
    promoDiscountBps: 0,
    monthlyFeeUsdCents: 0,
    monthlyLimitPi: 5000,
    features: [
      'WooCommerce gateway plugin',
      'Pi Testnet sandbox integration',
      'Up to 5,000 Pi monthly volume',
      'Standard webhook notifications',
    ],
  },
  [PlanTier.STARTER]: {
    planTier: PlanTier.STARTER,
    name: 'Merchant Starter',
    audience: 'For active online stores',
    feePercentageBps: 100, // 1.00%
    fixedFeeStroops: 0,
    minFeeStroops: 10_000, // 0.001 Pi
    maxFeeStroops: 350_000_000, // 35 Pi cap
    promoDiscountBps: 0,
    monthlyFeeUsdCents: 2900,
    monthlyLimitPi: 25000,
    features: [
      'WooCommerce + JS/PHP SDK access',
      'Buyer-seller matching engine listings',
      'Automated reconciliation & CSV ledger export',
      'Up to 25,000 Pi monthly volume',
    ],
  },
  [PlanTier.PROFESSIONAL]: {
    planTier: PlanTier.PROFESSIONAL,
    name: 'Growth & Multi-Store',
    audience: 'For scaling commerce operations',
    feePercentageBps: 75, // 0.75%
    fixedFeeStroops: 0,
    minFeeStroops: 10_000,
    maxFeeStroops: 250_000_000, // 25 Pi cap
    promoDiscountBps: 0,
    monthlyFeeUsdCents: 9900,
    monthlyLimitPi: 250000,
    features: [
      'Multi-store & multi-platform connectors',
      'Priority matching & B2B RFQ responses',
      'Advanced fraud & velocity rule customization',
      'Dedicated webhook retry queue & SLA',
    ],
  },
  [PlanTier.ENTERPRISE]: {
    planTier: PlanTier.ENTERPRISE,
    name: 'Enterprise Infrastructure',
    audience: 'For wholesale & high-volume ecosystems',
    feePercentageBps: 50, // 0.50%
    fixedFeeStroops: 0,
    minFeeStroops: 10_000,
    maxFeeStroops: 150_000_000, // 15 Pi cap
    promoDiscountBps: 0,
    monthlyFeeUsdCents: 29900,
    monthlyLimitPi: null,
    features: [
      'Custom KYB-gated high-value limits',
      'Dedicated integration engineering',
      'Custom commission agreements & volume tiers',
      'Immutable audit log streaming',
    ],
  },
};
