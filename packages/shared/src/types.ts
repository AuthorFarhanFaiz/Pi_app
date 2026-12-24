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

export const INTERNAL_PI_OAUTH_EMAIL_DOMAIN = '@pi-oauth.local';

export function isInternalPiOauthEmail(email: string | null | undefined): boolean {
  return Boolean(email && email.trim().toLowerCase().endsWith(INTERNAL_PI_OAUTH_EMAIL_DOMAIN));
}

export function normalizePublicEmail(email: string | null | undefined): string | null {
  if (!email || !email.trim() || isInternalPiOauthEmail(email)) {
    return null;
  }
  return email;
}

export function formatInternalPiOauthEmail(piUid: string): string {
  const clean = piUid.trim().toLowerCase().replace(/[^a-z0-9._-]/g, '_');
  let hash = 0x811c9dc5;
  for (let i = 0; i < piUid.length; i++) {
    hash ^= piUid.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  const suffix = (hash >>> 0).toString(16).padStart(8, '0');
  return `pi-uid.${clean}.${suffix}${INTERNAL_PI_OAUTH_EMAIL_DOMAIN}`;
}

export enum AvailabilityStatus {
  IN_STOCK = 'IN_STOCK',
  LOW_STOCK = 'LOW_STOCK',
  OUT_OF_STOCK = 'OUT_OF_STOCK',
  DISCONTINUED = 'DISCONTINUED',
}

export enum ConnectorSourceType {
  MANUAL = 'MANUAL',
  CSV = 'CSV',
  API = 'API',
  WOOCOMMERCE = 'WOOCOMMERCE',
  SHOPIFY = 'SHOPIFY',
  CUSTOM = 'CUSTOM',
}

export enum ConnectorType {
  WOOCOMMERCE = 'WOOCOMMERCE',
  SHOPIFY = 'SHOPIFY',
  CUSTOM_API = 'CUSTOM_API',
  CSV_FEED = 'CSV_FEED',
  MANUAL = 'MANUAL',
}

export enum SyncJobStatus {
  PENDING = 'PENDING',
  RUNNING = 'RUNNING',
  SUCCEEDED = 'SUCCEEDED',
  PARTIAL = 'PARTIAL',
  FAILED = 'FAILED',
}

export enum OrderLifecycleStage {
  CART = 'CART',
  CREATED = 'CREATED',
  AWAITING_PAYMENT = 'AWAITING_PAYMENT',
  PAID = 'PAID',
  CONFIRMED = 'CONFIRMED',
  PROCESSING = 'PROCESSING',
  READY_FOR_SHIPMENT = 'READY_FOR_SHIPMENT',
  SHIPPED = 'SHIPPED',
  IN_TRANSIT = 'IN_TRANSIT',
  OUT_FOR_DELIVERY = 'OUT_FOR_DELIVERY',
  DELIVERED = 'DELIVERED',
  CANCELLED = 'CANCELLED',
  RETURN_REQUESTED = 'RETURN_REQUESTED',
  RETURN_APPROVED = 'RETURN_APPROVED',
  RETURN_REJECTED = 'RETURN_REJECTED',
  RETURNED = 'RETURNED',
  REFUND_PENDING = 'REFUND_PENDING',
  REFUNDED = 'REFUNDED',
  DISPUTED = 'DISPUTED',
}

export enum ReturnRequestStatus {
  REQUESTED = 'REQUESTED',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
  RETURNED = 'RETURNED',
  REFUND_LINKED = 'REFUND_LINKED',
}

export interface ProductVariant {
  sku: string;
  label: string;
  pricePi?: string;
  stock?: number;
  attributes?: Record<string, string>;
}

export interface ShippingAddress {
  recipientName: string;
  line1: string;
  line2?: string;
  city: string;
  stateOrProvince?: string;
  postalCode: string;
  countryCode: string;
  phone?: string;
}

export interface CartItemSummary {
  id: string;
  listingType: 'PRODUCT' | 'SERVICE';
  listingId: string;
  merchantId: string;
  merchantName: string;
  title: string;
  sku: string;
  variantSku: string | null;
  variantLabel: string | null;
  quantity: number;
  unitPricePi: string;
  effectiveUnitPricePi: string;
  lineTotalPi: string;
  availableStock: number | null;
  availabilityStatus: AvailabilityStatus;
  imageUrl: string | null;
}


