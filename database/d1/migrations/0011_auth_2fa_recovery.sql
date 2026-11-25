-- Trade Connect Pi - Migration 0011: Hardened 2FA (Encrypted Secret Staging, Step Replay Guard, Recovery Codes), Pi Link Timestamp & Password Reset Tokens
-- Purely additive forward-only migration (zero DROP TABLE) so Cloudflare D1 data and ON DELETE CASCADE relations remain 100% untouched.

ALTER TABLE users ADD COLUMN mfa_pending_secret TEXT;
ALTER TABLE users ADD COLUMN mfa_last_used_step INTEGER;
ALTER TABLE users ADD COLUMN mfa_recovery_codes_json TEXT;
ALTER TABLE users ADD COLUMN pi_linked_at TEXT;

CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user ON password_reset_tokens(user_id);
CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_expires ON password_reset_tokens(expires_at);
