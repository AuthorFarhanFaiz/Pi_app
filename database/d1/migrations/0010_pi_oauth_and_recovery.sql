-- Trade Connect Pi - Migration 0010: Pi OAuth Identity, Order Email Lookup Index & Crash-Safe Payment Recovery
-- Purely additive migration (zero DROP TABLE) so Cloudflare D1 ON DELETE CASCADE relations remain 100% untouched.

ALTER TABLE users ADD COLUMN pi_wallet_address TEXT;

CREATE INDEX IF NOT EXISTS idx_orders_buyer_email ON orders(LOWER(buyer_email));

ALTER TABLE payments ADD COLUMN pi_completed_at TEXT;
ALTER TABLE payments ADD COLUMN local_settlement_status TEXT NOT NULL DEFAULT 'NONE';
ALTER TABLE payments ADD COLUMN recovery_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE payments ADD COLUMN last_recovery_error TEXT;
