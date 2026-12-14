-- Trade Connect Pi - Migration 0012: Blockchain Verification Addresses & Safe Seller Payout Ledger
-- Purely additive forward-only migration (zero DROP TABLE) so Cloudflare D1 data and ON DELETE CASCADE relations remain 100% untouched.

ALTER TABLE payments ADD COLUMN sender_address TEXT;
ALTER TABLE payments ADD COLUMN receiver_address TEXT;
ALTER TABLE payments ADD COLUMN pi_direction TEXT DEFAULT 'user_to_app';

CREATE TABLE IF NOT EXISTS seller_payouts (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL REFERENCES merchants(id),
  order_id TEXT NOT NULL UNIQUE REFERENCES orders(id),
  payment_id TEXT NOT NULL UNIQUE REFERENCES payments(id),
  network_environment TEXT NOT NULL CHECK (network_environment IN ('TESTNET', 'MAINNET')),
  gross_stroops INTEGER NOT NULL CHECK (gross_stroops > 0),
  commission_stroops INTEGER NOT NULL CHECK (commission_stroops >= 0),
  net_payout_stroops INTEGER NOT NULL CHECK (net_payout_stroops > 0),
  destination_wallet TEXT,
  payout_method TEXT NOT NULL DEFAULT 'A2U_DISABLED_PENDING_ELIGIBILITY' CHECK (
    payout_method IN ('A2U_DISABLED_PENDING_ELIGIBILITY', 'MANUAL_REVIEW', 'PI_A2U_OFFICIAL')
  ),
  status TEXT NOT NULL DEFAULT 'UNPAID_LEDGER_ACCRUED' CHECK (
    status IN (
      'UNPAID_LEDGER_ACCRUED',
      'MANUAL_REVIEW',
      'READY_FOR_PAYOUT',
      'PROCESSING',
      'SETTLED',
      'FAILED',
      'REVERSED_REFUND'
    )
  ),
  idempotency_key TEXT NOT NULL UNIQUE,
  pi_a2u_payment_id TEXT UNIQUE,
  payout_txid TEXT UNIQUE,
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  last_error TEXT,
  notes TEXT,
  verified_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_seller_payouts_merchant_status ON seller_payouts(merchant_id, status);
CREATE INDEX IF NOT EXISTS idx_seller_payouts_order ON seller_payouts(order_id);
