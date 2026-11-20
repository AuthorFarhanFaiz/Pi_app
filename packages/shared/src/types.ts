export enum UserRole {
  BUYER = 'BUYER',
  MERCHANT = 'MERCHANT',
  ADMIN = 'ADMIN',
  SUPER_ADMIN = 'SUPER_ADMIN',
}

export enum PaymentStatus {
  PENDING = 'PENDING',
  APPROVED = 'APPROVED',
  COMPLETED = 'COMPLETED',
  FAILED = 'FAILED',
  CANCELLED = 'CANCELLED',
  EXPIRED = 'EXPIRED',
  REFUND_PENDING = 'REFUND_PENDING',
  REFUNDED = 'REFUNDED',
  DISPUTED = 'DISPUTED',
}

export enum OrderStatus {
  CREATED = 'CREATED',
  AWAITING_PAYMENT = 'AWAITING_PAYMENT',
  PAID = 'PAID',
  PROCESSING = 'PROCESSING',
  FULFILLED = 'FULFILLED',
  CANCELLED = 'CANCELLED',
  REFUND_PENDING = 'REFUND_PENDING',
  REFUNDED = 'REFUNDED',
  DISPUTED = 'DISPUTED',
}

export enum MerchantVerificationStatus {
  UNVERIFIED = 'UNVERIFIED',
  PENDING_REVIEW = 'PENDING_REVIEW',
  VERIFIED = 'VERIFIED',
  SUSPENDED = 'SUSPENDED',
  REJECTED = 'REJECTED',
}

export enum IntegrationPlatform {
  WOOCOMMERCE = 'WOOCOMMERCE',
  SHOPIFY = 'SHOPIFY',
  OPENCART = 'OPENCART',
  MAGENTO = 'MAGENTO',
  CUSTOM_JS = 'CUSTOM_JS',
  CUSTOM_PHP = 'CUSTOM_PHP',
  DIGITAL_STORE = 'DIGITAL_STORE',
  FREELANCE_SERVICE = 'FREELANCE_SERVICE',
  BOOKING = 'BOOKING',
  B2B_WHOLESALE = 'B2B_WHOLESALE',
}

export enum PlanTier {
  FREE = 'FREE',
  STARTER = 'STARTER',
  PROFESSIONAL = 'PROFESSIONAL',
  ENTERPRISE = 'ENTERPRISE',
}

export enum RiskLevel {
  LOW = 'LOW',
  MEDIUM = 'MEDIUM',
  HIGH = 'HIGH',
  BLOCKED = 'BLOCKED',
}

export interface FeeRuleConfig {
  planTier: PlanTier;
  feePercentageBps: number; // e.g., 100 = 1.00%
  fixedFeeStroops: number; // 1 Pi = 10_000_000 stroops
  minFeeStroops: number;
  maxFeeStroops: number;
  promoDiscountBps: number;
  monthlyFeeUsdCents: number;
}

export interface CommissionBreakdown {
  grossStroops: number;
  feeStroops: number;
  netSellerStroops: number;
  grossPi: string;
  feePi: string;
  netSellerPi: string;
  effectiveRateBps: number;
  ruleApplied: string;
  microtransactionViable: boolean;
}

export interface PiPaymentDTO {
  identifier: string;
  user_uid: string;
  amount: number;
  memo: string;
  metadata: Record<string, unknown>;
  from_address: string;
  to_address: string;
  direction: 'user_to_app' | 'app_to_user';
  created_at: string;
  network: 'Pi Testnet' | 'Pi Network';
  status: {
    developer_approved: boolean;
    transaction_verified: boolean;
    developer_completed: boolean;
    cancelled: boolean;
    user_cancelled: boolean;
  };
  transaction: null | {
    txid: string;
    verified: boolean;
    _link: string;
  };
}
