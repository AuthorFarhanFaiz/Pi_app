-- PI TRADE CONNECT — Migration 0013: Persistent Shopping Cart, Modular Merchant Inventory Sync, Atomic Reservations & Granular Order Lifecycle

-- 1. Extend products with normalized variants, attributes, availability status & connector provenance
ALTER TABLE products ADD COLUMN variants_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE products ADD COLUMN attributes_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE products ADD COLUMN availability_status TEXT NOT NULL DEFAULT 'IN_STOCK' CHECK (availability_status IN ('IN_STOCK', 'LOW_STOCK', 'OUT_OF_STOCK', 'DISCONTINUED'));
ALTER TABLE products ADD COLUMN source_type TEXT NOT NULL DEFAULT 'MANUAL' CHECK (source_type IN ('MANUAL', 'CSV', 'API', 'WOOCOMMERCE', 'SHOPIFY', 'CUSTOM'));
ALTER TABLE products ADD COLUMN external_product_id TEXT;
ALTER TABLE products ADD COLUMN external_store_id TEXT;
ALTER TABLE products ADD COLUMN last_synced_at TEXT;

CREATE INDEX IF NOT EXISTS idx_products_external_ref ON products(merchant_id, external_store_id, external_product_id);

-- 2. Extend orders with granular lifecycle tracking, shipping snapshot & lifecycle timestamps
ALTER TABLE orders ADD COLUMN lifecycle_stage TEXT NOT NULL DEFAULT 'AWAITING_PAYMENT';
ALTER TABLE orders ADD COLUMN shipping_address_json TEXT;
ALTER TABLE orders ADD COLUMN estimated_delivery_at TEXT;
ALTER TABLE orders ADD COLUMN confirmed_at TEXT;
ALTER TABLE orders ADD COLUMN shipped_at TEXT;
ALTER TABLE orders ADD COLUMN delivered_at TEXT;
ALTER TABLE orders ADD COLUMN cancelled_reason TEXT;

-- 3. Persistent Shopping Carts & Cart Items (supports both authenticated users & guest checkout sessions)
CREATE TABLE IF NOT EXISTS shopping_carts (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  guest_session_id TEXT,
  buyer_email TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'CHECKED_OUT', 'ABANDONED')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_shopping_carts_user ON shopping_carts(user_id, status);
CREATE INDEX IF NOT EXISTS idx_shopping_carts_guest ON shopping_carts(guest_session_id, status);

CREATE TABLE IF NOT EXISTS cart_items (
  id TEXT PRIMARY KEY,
  cart_id TEXT NOT NULL REFERENCES shopping_carts(id) ON DELETE CASCADE,
  listing_type TEXT NOT NULL CHECK (listing_type IN ('PRODUCT', 'SERVICE')),
  listing_id TEXT NOT NULL,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  variant_sku TEXT,
  variant_label TEXT,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  added_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(cart_id, listing_type, listing_id, variant_sku)
);

CREATE INDEX IF NOT EXISTS idx_cart_items_cart ON cart_items(cart_id);

-- 4. Atomic Inventory Reservations (prevents overselling under concurrent Pi payments & releases on cancel/expire)
CREATE TABLE IF NOT EXISTS inventory_reservations (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  status TEXT NOT NULL DEFAULT 'RESERVED' CHECK (status IN ('RESERVED', 'COMMITTED', 'RELEASED', 'EXPIRED')),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_inventory_reservations_order ON inventory_reservations(order_id, status);
CREATE INDEX IF NOT EXISTS idx_inventory_reservations_product ON inventory_reservations(product_id, status);

-- 5. Modular Merchant Store Connectors (encrypted credentials, webhook HMAC secret, sync health)
CREATE TABLE IF NOT EXISTS merchant_store_connectors (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL UNIQUE REFERENCES merchant_stores(id) ON DELETE CASCADE,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  connector_type TEXT NOT NULL CHECK (connector_type IN ('WOOCOMMERCE', 'SHOPIFY', 'CUSTOM_API', 'CSV_FEED', 'MANUAL')),
  sync_mode TEXT NOT NULL DEFAULT 'MANUAL' CHECK (sync_mode IN ('MANUAL', 'WEBHOOK', 'SCHEDULED')),
  sync_status TEXT NOT NULL DEFAULT 'CONFIGURED' CHECK (sync_status IN ('CONFIGURED', 'AUTHENTICATED', 'SYNCING', 'HEALTHY', 'ERROR', 'PAUSED')),
  api_base_url TEXT,
  credentials_enc TEXT,
  webhook_secret_hash TEXT,
  webhook_secret_enc TEXT,
  settings_json TEXT NOT NULL DEFAULT '{}',
  last_synced_at TEXT,
  last_sync_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_merchant_connectors_merchant ON merchant_store_connectors(merchant_id);

-- 6. Inventory Synchronization Job History & Bounded Retry Ledger
CREATE TABLE IF NOT EXISTS synchronization_jobs (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  store_id TEXT REFERENCES merchant_stores(id) ON DELETE SET NULL,
  job_type TEXT NOT NULL CHECK (job_type IN ('FULL_IMPORT', 'INVENTORY_SYNC', 'PRICE_SYNC', 'CSV_IMPORT', 'WEBHOOK_DELTA')),
  trigger_source TEXT NOT NULL DEFAULT 'MERCHANT_MANUAL' CHECK (trigger_source IN ('MERCHANT_MANUAL', 'WEBHOOK', 'CRON', 'RETRY')),
  status TEXT NOT NULL DEFAULT 'RUNNING' CHECK (status IN ('PENDING', 'RUNNING', 'SUCCEEDED', 'PARTIAL', 'FAILED')),
  items_total INTEGER NOT NULL DEFAULT 0,
  items_created INTEGER NOT NULL DEFAULT 0,
  items_updated INTEGER NOT NULL DEFAULT 0,
  items_skipped INTEGER NOT NULL DEFAULT 0,
  items_failed INTEGER NOT NULL DEFAULT 0,
  retry_count INTEGER NOT NULL DEFAULT 0,
  max_retries INTEGER NOT NULL DEFAULT 3,
  error_summary TEXT,
  error_details_json TEXT NOT NULL DEFAULT '[]',
  payload_snapshot_json TEXT,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_sync_jobs_merchant_created ON synchronization_jobs(merchant_id, created_at);
CREATE INDEX IF NOT EXISTS idx_sync_jobs_store ON synchronization_jobs(store_id, status);

-- 7. Order Shipments, Carrier Tracking & Estimated Delivery
CREATE TABLE IF NOT EXISTS order_shipments (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  carrier TEXT,
  tracking_number TEXT,
  tracking_url TEXT,
  shipping_method TEXT,
  estimated_delivery_at TEXT,
  shipped_at TEXT,
  delivered_at TEXT,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_order_shipments_order ON order_shipments(order_id);

-- 8. Buyer-Visible Order Lifecycle Timeline Events
CREATE TABLE IF NOT EXISTS order_timeline_events (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  stage TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('SYSTEM', 'BUYER', 'MERCHANT', 'ADMIN')),
  actor_user_id TEXT REFERENCES users(id),
  title TEXT NOT NULL,
  description TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_order_timeline_order ON order_timeline_events(order_id, created_at);

-- 9. Return Requests Workflow (linked cleanly to existing Pi refund settlement ledger)
CREATE TABLE IF NOT EXISTS return_requests (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  payment_id TEXT REFERENCES payments(id),
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  buyer_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason_category TEXT NOT NULL CHECK (reason_category IN ('DAMAGED', 'NOT_AS_DESCRIBED', 'MISSING_ITEMS', 'WRONG_ITEM', 'CHANGED_MIND', 'OTHER')),
  description TEXT NOT NULL,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  eligibility_status TEXT NOT NULL DEFAULT 'ELIGIBLE' CHECK (eligibility_status IN ('ELIGIBLE', 'REVIEW_REQUIRED', 'INELIGIBLE')),
  status TEXT NOT NULL DEFAULT 'REQUESTED' CHECK (status IN ('REQUESTED', 'APPROVED', 'REJECTED', 'RETURNED', 'REFUND_LINKED')),
  merchant_notes TEXT,
  return_carrier TEXT,
  return_tracking_number TEXT,
  refund_id TEXT REFERENCES refunds(id),
  reviewed_by_user_id TEXT REFERENCES users(id),
  reviewed_at TEXT,
  returned_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_return_requests_order ON return_requests(order_id);
CREATE INDEX IF NOT EXISTS idx_return_requests_merchant ON return_requests(merchant_id, status);
CREATE INDEX IF NOT EXISTS idx_return_requests_buyer ON return_requests(buyer_user_id, created_at);
