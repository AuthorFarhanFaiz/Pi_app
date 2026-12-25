-- TRADE CONNECT PI - Migration 0014: Isolated Testnet App-to-User (A2U) 5-Wallet Eligibility Ledger
-- Purely additive forward-only migration (zero DROP TABLE).
-- Strictly scoped to TESTNET via CHECK constraint (network_environment = 'TESTNET') so Mainnet remains 100% isolated.

CREATE TABLE IF NOT EXISTS testnet_a2u_payouts (
  id TEXT PRIMARY KEY,
  network_environment TEXT NOT NULL CHECK (network_environment = 'TESTNET'),
  purpose TEXT NOT NULL CHECK (purpose IN ('ELIGIBILITY_FIVE_WALLETS', 'TESTNET_SELLER_PAYOUT', 'TESTNET_TEST_PAYOUT')),
  recipient_user_id TEXT NOT NULL REFERENCES users(id),
  recipient_pi_uid TEXT NOT NULL,
  recipient_pi_username TEXT,
  recipient_wallet_address TEXT,
  amount_stroops INTEGER NOT NULL CHECK (amount_stroops > 0),
  memo TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  idempotency_key TEXT NOT NULL UNIQUE,
  pi_a2u_payment_id TEXT UNIQUE,
  txid TEXT UNIQUE,
  from_address TEXT,
  to_address TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING_CREATE' CHECK (
    status IN (
      'PENDING_CREATE',
      'PAYMENT_CREATED',
      'TX_SUBMITTED',
      'COMPLETED',
      'FAILED',
      'CANCELLED'
    )
  ),
  seller_payout_id TEXT REFERENCES seller_payouts(id),
  initiated_by_user_id TEXT NOT NULL REFERENCES users(id),
  error_code TEXT,
  error_message TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  completed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_testnet_a2u_status_created
  ON testnet_a2u_payouts(status, created_at);

CREATE INDEX IF NOT EXISTS idx_testnet_a2u_recipient_uid
  ON testnet_a2u_payouts(recipient_pi_uid, status);

CREATE INDEX IF NOT EXISTS idx_testnet_a2u_seller_payout
  ON testnet_a2u_payouts(seller_payout_id);

-- Prevent concurrent in-flight A2U payouts to the same Pi UID
CREATE UNIQUE INDEX IF NOT EXISTS uniq_testnet_a2u_active_pi_uid
  ON testnet_a2u_payouts(recipient_pi_uid)
  WHERE status IN ('PENDING_CREATE', 'PAYMENT_CREATED', 'TX_SUBMITTED');

-- Enforce unique Testnet Pi UID per 5-wallet eligibility milestone (cannot pay same Pi UID twice for eligibility)
CREATE UNIQUE INDEX IF NOT EXISTS uniq_testnet_a2u_eligibility_pi_uid
  ON testnet_a2u_payouts(recipient_pi_uid)
  WHERE purpose = 'ELIGIBILITY_FIVE_WALLETS'
    AND status IN ('PENDING_CREATE', 'PAYMENT_CREATED', 'TX_SUBMITTED', 'COMPLETED');

-- Enforce unique platform user per 5-wallet eligibility milestone
CREATE UNIQUE INDEX IF NOT EXISTS uniq_testnet_a2u_eligibility_user_id
  ON testnet_a2u_payouts(recipient_user_id)
  WHERE purpose = 'ELIGIBILITY_FIVE_WALLETS'
    AND status IN ('PENDING_CREATE', 'PAYMENT_CREATED', 'TX_SUBMITTED', 'COMPLETED');

INSERT OR IGNORE INTO system_settings (key, value, description)
VALUES (
  'testnet_a2u_eligibility_enabled',
  'false',
  'Allows Super Admin / Admin to execute isolated Testnet-only App-to-User (A2U) payments toward the 5-unique-wallet Mainnet eligibility requirement. Blocked in Mainnet.'
);
