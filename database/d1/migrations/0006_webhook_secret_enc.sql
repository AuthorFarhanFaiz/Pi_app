-- Migration 0006: Encrypted per-endpoint webhook signing secret storage
-- Allows server-side HMAC-SHA256 signing to match the exact whsec_* key issued to merchant/WooCommerce endpoints.

ALTER TABLE webhook_endpoints ADD COLUMN signing_secret_enc TEXT NOT NULL DEFAULT '';
