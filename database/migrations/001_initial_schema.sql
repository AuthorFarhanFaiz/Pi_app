-- PI TRADE CONNECT — Normalized Relational Database Schema (Migration 001)
-- Monetary precision: INTEGER stroops (1 Pi = 10,000,000 stroops). Zero floating-point financial columns.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS system_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  description TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('BUYER', 'MERCHANT', 'ADMIN', 'SUPER_ADMIN')),
  full_name TEXT NOT NULL,
  email_verified INTEGER NOT NULL DEFAULT 0,
  email_verification_token TEXT,
  pi_uid TEXT UNIQUE,
  pi_username TEXT,
  mfa_enabled INTEGER NOT NULL DEFAULT 0,
  mfa_secret TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUSPENDED', 'LOCKED')),
  failed_login_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_users_role ON users(role);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  csrf_token TEXT NOT NULL,
  ip_address TEXT,
  user_agent TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);

CREATE TABLE IF NOT EXISTS buyer_profiles (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  default_region TEXT NOT NULL DEFAULT 'GLOBAL',
  shipping_country TEXT,
  preferred_currency TEXT NOT NULL DEFAULT 'PI',
  risk_score INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS merchants (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  business_name TEXT NOT NULL,
  legal_entity_type TEXT NOT NULL CHECK (legal_entity_type IN ('INDIVIDUAL', 'SOLE_PROPRIETOR', 'LLC', 'CORPORATION', 'PARTNERSHIP')),
  registration_number TEXT,
  tax_id TEXT,
  country TEXT NOT NULL,
  website_url TEXT,
  support_email TEXT NOT NULL,
  verification_status TEXT NOT NULL DEFAULT 'UNVERIFIED' CHECK (verification_status IN ('UNVERIFIED', 'PENDING_REVIEW', 'VERIFIED', 'SUSPENDED', 'REJECTED')),
  plan_tier TEXT NOT NULL DEFAULT 'FREE' CHECK (plan_tier IN ('FREE', 'STARTER', 'PROFESSIONAL', 'ENTERPRISE')),
  custom_fee_bps INTEGER,
  pi_app_wallet_public TEXT,
  reputation_avg_x100 INTEGER NOT NULL DEFAULT 0,
  completed_order_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_merchants_verification ON merchants(verification_status);

CREATE TABLE IF NOT EXISTS merchant_verifications (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  submission_type TEXT NOT NULL CHECK (submission_type IN ('INDIVIDUAL_KYC', 'BUSINESS_KYB')),
  document_reference TEXT NOT NULL,
  jurisdiction TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING_REVIEW' CHECK (status IN ('PENDING_REVIEW', 'APPROVED', 'REJECTED')),
  reviewer_user_id TEXT REFERENCES users(id),
  review_notes TEXT,
  submitted_at TEXT NOT NULL DEFAULT (datetime('now')),
  reviewed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_merchant_verifications_merchant ON merchant_verifications(merchant_id);

CREATE TABLE IF NOT EXISTS merchant_stores (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  store_name TEXT NOT NULL,
  platform TEXT NOT NULL CHECK (platform IN ('WOOCOMMERCE', 'SHOPIFY', 'OPENCART', 'MAGENTO', 'CUSTOM_JS', 'CUSTOM_PHP', 'DIGITAL_STORE', 'FREELANCE_SERVICE', 'BOOKING', 'B2B_WHOLESALE')),
  store_url TEXT NOT NULL,
  environment TEXT NOT NULL DEFAULT 'TESTNET' CHECK (environment IN ('TESTNET', 'MAINNET')),
  integration_status TEXT NOT NULL DEFAULT 'CONFIGURED' CHECK (integration_status IN ('CONFIGURED', 'CONNECTED', 'PAUSED', 'DISABLED')),
  plugin_version TEXT,
  last_sync_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(merchant_id, store_url)
);

CREATE INDEX IF NOT EXISTS idx_merchant_stores_merchant ON merchant_stores(merchant_id);

CREATE TABLE IF NOT EXISTS categories (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT,
  parent_id TEXT REFERENCES categories(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  store_id TEXT REFERENCES merchant_stores(id) ON DELETE SET NULL,
  category_id TEXT NOT NULL REFERENCES categories(id),
  sku TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  price_stroops INTEGER NOT NULL CHECK (price_stroops > 0),
  discount_bps INTEGER NOT NULL DEFAULT 0 CHECK (discount_bps >= 0 AND discount_bps <= 9000),
  delivery_regions_json TEXT NOT NULL DEFAULT '["GLOBAL"]',
  image_url TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(merchant_id, sku)
);

CREATE INDEX IF NOT EXISTS idx_products_category ON products(category_id);
CREATE INDEX IF NOT EXISTS idx_products_active ON products(is_active);

CREATE TABLE IF NOT EXISTS services (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  store_id TEXT REFERENCES merchant_stores(id) ON DELETE SET NULL,
  category_id TEXT NOT NULL REFERENCES categories(id),
  service_code TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  rate_stroops INTEGER NOT NULL CHECK (rate_stroops > 0),
  billing_unit TEXT NOT NULL DEFAULT 'FIXED' CHECK (billing_unit IN ('FIXED', 'HOURLY', 'MILESTONE')),
  delivery_days INTEGER NOT NULL DEFAULT 7,
  delivery_regions_json TEXT NOT NULL DEFAULT '["GLOBAL"]',
  image_url TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(merchant_id, service_code)
);

CREATE TABLE IF NOT EXISTS inventory (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL UNIQUE REFERENCES products(id) ON DELETE CASCADE,
  quantity_available INTEGER NOT NULL DEFAULT 0 CHECK (quantity_available >= 0),
  reserved_quantity INTEGER NOT NULL DEFAULT 0 CHECK (reserved_quantity >= 0),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS purchase_requests (
  id TEXT PRIMARY KEY,
  buyer_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category_id TEXT NOT NULL REFERENCES categories(id),
  title TEXT NOT NULL,
  specifications TEXT NOT NULL,
  max_price_stroops INTEGER NOT NULL CHECK (max_price_stroops > 0),
  quantity INTEGER NOT NULL DEFAULT 1 CHECK (quantity > 0),
  delivery_region TEXT NOT NULL DEFAULT 'GLOBAL',
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'MATCHED', 'ACCEPTED', 'CLOSED', 'SPAM_FLAGGED')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_purchase_requests_status ON purchase_requests(status);

CREATE TABLE IF NOT EXISTS seller_offers (
  id TEXT PRIMARY KEY,
  purchase_request_id TEXT NOT NULL REFERENCES purchase_requests(id) ON DELETE CASCADE,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  listing_type TEXT NOT NULL CHECK (listing_type IN ('PRODUCT', 'SERVICE')),
  listing_id TEXT NOT NULL,
  offered_price_stroops INTEGER NOT NULL CHECK (offered_price_stroops > 0),
  delivery_terms TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'SUBMITTED' CHECK (status IN ('SUBMITTED', 'ACCEPTED', 'DECLINED', 'WITHDRAWN')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(purchase_request_id, merchant_id, listing_id)
);

CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY,
  purchase_request_id TEXT NOT NULL REFERENCES purchase_requests(id) ON DELETE CASCADE,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  listing_type TEXT NOT NULL CHECK (listing_type IN ('PRODUCT', 'SERVICE')),
  listing_id TEXT NOT NULL,
  match_score INTEGER NOT NULL CHECK (match_score >= 0 AND match_score <= 100),
  reasons_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'SUGGESTED' CHECK (status IN ('SUGGESTED', 'OFFER_SENT', 'ACCEPTED', 'DISMISSED')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(purchase_request_id, listing_type, listing_id)
);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  order_reference TEXT NOT NULL UNIQUE,
  external_order_id TEXT,
  merchant_id TEXT NOT NULL REFERENCES merchants(id),
  store_id TEXT REFERENCES merchant_stores(id),
  buyer_user_id TEXT REFERENCES users(id),
  buyer_email TEXT NOT NULL,
  subtotal_stroops INTEGER NOT NULL CHECK (subtotal_stroops > 0),
  discount_stroops INTEGER NOT NULL DEFAULT 0 CHECK (discount_stroops >= 0),
  service_fee_stroops INTEGER NOT NULL DEFAULT 0 CHECK (service_fee_stroops >= 0),
  total_stroops INTEGER NOT NULL CHECK (total_stroops > 0),
  status TEXT NOT NULL DEFAULT 'CREATED' CHECK (status IN ('CREATED', 'AWAITING_PAYMENT', 'PAID', 'PROCESSING', 'FULFILLED', 'CANCELLED', 'REFUND_PENDING', 'REFUNDED', 'DISPUTED')),
  source_platform TEXT NOT NULL DEFAULT 'DIRECT_WEB',
  delivery_status TEXT NOT NULL DEFAULT 'PENDING',
  delivery_evidence TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_orders_merchant ON orders(merchant_id);
CREATE INDEX IF NOT EXISTS idx_orders_buyer ON orders(buyer_user_id);
CREATE INDEX IF NOT EXISTS idx_orders_external ON orders(merchant_id, external_order_id);

CREATE TABLE IF NOT EXISTS order_items (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  item_type TEXT NOT NULL CHECK (item_type IN ('PRODUCT', 'SERVICE', 'EXTERNAL_CART_ITEM')),
  item_id TEXT,
  title TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price_stroops INTEGER NOT NULL CHECK (unit_price_stroops > 0),
  line_total_stroops INTEGER NOT NULL CHECK (line_total_stroops > 0)
);

CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  merchant_id TEXT NOT NULL REFERENCES merchants(id),
  pi_payment_id TEXT NOT NULL UNIQUE,
  pi_txid TEXT UNIQUE,
  network_environment TEXT NOT NULL CHECK (network_environment IN ('TESTNET', 'MAINNET')),
  amount_stroops INTEGER NOT NULL CHECK (amount_stroops > 0),
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'APPROVED', 'COMPLETED', 'FAILED', 'CANCELLED', 'EXPIRED', 'REFUND_PENDING', 'REFUNDED', 'DISPUTED')),
  payer_pi_uid TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  verified_by_pi_api INTEGER NOT NULL DEFAULT 0,
  risk_score INTEGER NOT NULL DEFAULT 0,
  risk_level TEXT NOT NULL DEFAULT 'LOW',
  expires_at TEXT NOT NULL,
  approved_at TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_payments_order ON payments(order_id);
CREATE INDEX IF NOT EXISTS idx_payments_merchant ON payments(merchant_id);
CREATE INDEX IF NOT EXISTS idx_payments_status ON payments(status);

CREATE TABLE IF NOT EXISTS payment_events (
  id TEXT PRIMARY KEY,
  payment_id TEXT NOT NULL REFERENCES payments(id) ON DELETE CASCADE,
  previous_status TEXT,
  new_status TEXT NOT NULL,
  event_source TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_payment_events_payment ON payment_events(payment_id);

CREATE TABLE IF NOT EXISTS transactions (
  id TEXT PRIMARY KEY,
  payment_id TEXT NOT NULL REFERENCES payments(id),
  order_id TEXT NOT NULL REFERENCES orders(id),
  merchant_id TEXT NOT NULL REFERENCES merchants(id),
  tx_type TEXT NOT NULL CHECK (tx_type IN ('PAYMENT_CAPTURE', 'PLATFORM_FEE', 'REFUND_REVERSAL')),
  gross_stroops INTEGER NOT NULL,
  fee_stroops INTEGER NOT NULL,
  net_stroops INTEGER NOT NULL,
  blockchain_txid TEXT,
  settlement_mode TEXT NOT NULL DEFAULT 'DIRECT_MERCHANT_APP' CHECK (settlement_mode IN ('DIRECT_MERCHANT_APP', 'FACILITATED_LEDGER_PENDING_KYB')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS commissions (
  id TEXT PRIMARY KEY,
  transaction_id TEXT NOT NULL UNIQUE REFERENCES transactions(id),
  merchant_id TEXT NOT NULL REFERENCES merchants(id),
  plan_tier TEXT NOT NULL,
  rule_applied TEXT NOT NULL,
  gross_stroops INTEGER NOT NULL,
  fee_stroops INTEGER NOT NULL,
  net_seller_stroops INTEGER NOT NULL,
  effective_rate_bps INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  plan_tier TEXT NOT NULL CHECK (plan_tier IN ('FREE', 'STARTER', 'PROFESSIONAL', 'ENTERPRISE')),
  status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'PAST_DUE', 'CANCELLED')),
  monthly_fee_usd_cents INTEGER NOT NULL DEFAULT 0,
  current_period_start TEXT NOT NULL,
  current_period_end TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS invoices (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  subscription_id TEXT REFERENCES subscriptions(id),
  invoice_number TEXT NOT NULL UNIQUE,
  amount_stroops INTEGER NOT NULL DEFAULT 0,
  amount_usd_cents INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('DRAFT', 'OPEN', 'PAID', 'VOID')),
  due_at TEXT NOT NULL,
  paid_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS refunds (
  id TEXT PRIMARY KEY,
  payment_id TEXT NOT NULL REFERENCES payments(id),
  order_id TEXT NOT NULL REFERENCES orders(id),
  merchant_id TEXT NOT NULL REFERENCES merchants(id),
  requested_by_user_id TEXT NOT NULL REFERENCES users(id),
  amount_stroops INTEGER NOT NULL CHECK (amount_stroops > 0),
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'REFUND_PENDING' CHECK (status IN ('REFUND_PENDING', 'APPROVED_FOR_MANUAL_EXECUTION', 'REFUNDED', 'REJECTED')),
  a2u_txid TEXT,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS disputes (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  payment_id TEXT NOT NULL REFERENCES payments(id),
  buyer_user_id TEXT NOT NULL REFERENCES users(id),
  merchant_id TEXT NOT NULL REFERENCES merchants(id),
  reason_category TEXT NOT NULL,
  description TEXT NOT NULL,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  merchant_response TEXT,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'MERCHANT_RESPONDED', 'UNDER_ADMIN_REVIEW', 'RESOLVED_BUYER', 'RESOLVED_MERCHANT', 'CLOSED')),
  resolution_notes TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS reviews (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL UNIQUE REFERENCES orders(id),
  merchant_id TEXT NOT NULL REFERENCES merchants(id),
  buyer_user_id TEXT NOT NULL REFERENCES users(id),
  rating INTEGER NOT NULL CHECK (rating >= 1 AND rating <= 5),
  comment TEXT NOT NULL,
  verified_purchase INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS api_credentials (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  key_prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  environment TEXT NOT NULL CHECK (environment IN ('TESTNET', 'MAINNET')),
  scopes_json TEXT NOT NULL DEFAULT '["orders:write","payments:read","payments:write"]',
  is_active INTEGER NOT NULL DEFAULT 1,
  last_used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_api_credentials_hash ON api_credentials(key_hash);

CREATE TABLE IF NOT EXISTS webhook_endpoints (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  signing_secret_hash TEXT NOT NULL,
  signing_secret_preview TEXT NOT NULL,
  events_json TEXT NOT NULL DEFAULT '["payment.completed","payment.failed","order.disputed"]',
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS webhook_events (
  id TEXT PRIMARY KEY,
  webhook_endpoint_id TEXT NOT NULL REFERENCES webhook_endpoints(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  delivery_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (delivery_status IN ('PENDING', 'DELIVERED', 'FAILED')),
  http_status INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  delivered_at TEXT
);

CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  is_read INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, is_read);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  actor_user_id TEXT REFERENCES users(id),
  actor_role TEXT,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  ip_address TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_entity ON audit_logs(entity_type, entity_id);

CREATE TABLE IF NOT EXISTS risk_events (
  id TEXT PRIMARY KEY,
  merchant_id TEXT REFERENCES merchants(id),
  payment_id TEXT REFERENCES payments(id),
  risk_score INTEGER NOT NULL,
  risk_level TEXT NOT NULL,
  reasons_json TEXT NOT NULL,
  resolved INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS admin_actions (
  id TEXT PRIMARY KEY,
  admin_user_id TEXT NOT NULL REFERENCES users(id),
  action_type TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  previous_state_json TEXT,
  new_state_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  idempotency_key TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  response_status INTEGER NOT NULL,
  response_body_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
