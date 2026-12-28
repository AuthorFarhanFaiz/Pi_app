-- Trade Connect Pi - Migration 0016: single-use, wallet-bound Pi recipient claims
-- Additive only. Raw claim tokens are never persisted; only SHA-256 hashes are stored.
CREATE TABLE IF NOT EXISTS pi_recipient_claims (
  id TEXT PRIMARY KEY,
  issued_by_user_id TEXT NOT NULL REFERENCES users(id),
  expected_wallet_address TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  claimed_by_user_id TEXT REFERENCES users(id),
  claimed_pi_uid TEXT,
  claimed_pi_username TEXT,
  claimed_wallet_address TEXT,
  claimed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (claimed_wallet_address IS NULL OR claimed_wallet_address = expected_wallet_address)
);
CREATE INDEX IF NOT EXISTS idx_pi_recipient_claims_expiry
  ON pi_recipient_claims(expires_at, claimed_at);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_pi_recipient_claim_uid
  ON pi_recipient_claims(claimed_pi_uid) WHERE claimed_pi_uid IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uniq_pi_recipient_claim_wallet
  ON pi_recipient_claims(claimed_wallet_address) WHERE claimed_wallet_address IS NOT NULL;
