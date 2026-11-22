-- PI TRADE CONNECT — Favorite Wallets, Merchant Recurring Plans, and Quick Send (D1 Migration 0003)

CREATE TABLE IF NOT EXISTS favorite_wallets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  wallet_address TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  merchant_id TEXT REFERENCES merchants(id) ON DELETE SET NULL,
  business_name TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, wallet_address)
);

CREATE INDEX IF NOT EXISTS idx_favorite_wallets_user ON favorite_wallets(user_id);

CREATE TABLE IF NOT EXISTS merchant_recurring_plans (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  plan_name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  interval TEXT NOT NULL CHECK (interval IN ('WEEKLY', 'MONTHLY', 'QUARTERLY', 'YEARLY')),
  amount_stroops INTEGER NOT NULL CHECK (amount_stroops > 0),
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_merchant_recurring_plans_merchant ON merchant_recurring_plans(merchant_id);

CREATE TABLE IF NOT EXISTS merchant_recurring_subscriptions (
  id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL REFERENCES merchant_recurring_plans(id) ON DELETE CASCADE,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  customer_email TEXT NOT NULL,
  customer_wallet_address TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'PAUSED', 'CANCELLED')),
  next_billing_at TEXT NOT NULL,
  last_billed_at TEXT,
  last_order_id TEXT REFERENCES orders(id) ON DELETE SET NULL,
  cycles_billed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_merchant_recurring_subs_merchant ON merchant_recurring_subscriptions(merchant_id);

CREATE TABLE IF NOT EXISTS quick_send_requests (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recipient_address TEXT NOT NULL,
  recipient_label TEXT NOT NULL DEFAULT '',
  amount_stroops INTEGER NOT NULL CHECK (amount_stroops > 0),
  memo TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL CHECK (mode IN ('PAYMENT_REQUEST', 'A2U_QUEUED')),
  order_id TEXT REFERENCES orders(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'PENDING_SETTLEMENT',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_quick_send_merchant ON quick_send_requests(merchant_id);
