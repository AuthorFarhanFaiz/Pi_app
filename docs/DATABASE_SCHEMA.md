# Database Schema

Defined across `database/d1/migrations/0001..0012_*.sql` (and mirrored for local SQLite parity in `database/migrations/`) with `PRAGMA foreign_keys = ON` and SQLite WAL mode for local Express preview.

## Migration History Summary (`0001`–`0012`)
- `0001_initial_schema.sql`: Core users, merchants, stores, catalog, orders, payments, transactions, refunds, disputes, webhooks, sessions, and system settings.
- `0002_transaction_notes.sql`: Payment memo/notes support (`payment_notes`).
- `0003_favorites_and_recurring.sql`: Favorite wallets (`favorite_wallets`) and subscription billing (`subscriptions`, `invoices`).
- `0004_immutable_audit_webauthn_2fa.sql`: WebAuthn passkeys (`webauthn_credentials`, `webauthn_challenges`), TOTP MFA fields, and append-only `audit_logs` SHA-256 hash-chain triggers (`UPDATE`/`DELETE` blocked).
- `0005_idle_session_timeout.sql`: Session sliding idle-expiration tracking (`last_activity_at`).
- `0006_webhook_secret_enc.sql`: AES-256-GCM encrypted webhook signing secret storage (`secret_enc`).
- `0007_seed_reference_data.sql`: Default categories and reference marketplace configuration.
- `0008_ai_assistant.sql`: User-owned AI conversation history (`ai_conversations`, `ai_messages`).
- `0009_security_rbac_integrity.sql`:
  - `idx_single_super_admin`: Unique partial index on `users(role) WHERE role = 'SUPER_ADMIN'`.
  - `idx_transactions_payment_type_unique`: Unique composite index on `transactions(payment_id, transaction_type)`.
  - `idx_orders_buyer_email` & `idx_payments_order_status`: Lookup indexes for buyer order history and active payments.
- `0010_pi_oauth_and_recovery.sql`: Nullable `email`/`password_hash` for Pi OAuth buyers, `inventory.quantity_available CHECK (quantity_available >= 0)` atomic oversell guard, and crash-safe payment settlement tracking (`local_settlement_status`, `recovery_attempts`, `pi_completed_at`, `last_recovery_error`).
- `0011_auth_2fa_recovery.sql`: Encrypted TOTP setup staging (`mfa_pending_secret`), step-replay prevention (`mfa_last_used_step`), single-use SHA-256 recovery codes (`mfa_recovery_codes_json`), Pi account link timestamps (`pi_linked_at`), and `password_reset_tokens`.
- `0012_blockchain_ledger_and_payouts.sql`: Additive blockchain address verification columns (`payments.sender_address`, `payments.receiver_address`, `payments.pi_direction`) and accrued seller settlement ledger (`seller_payouts` with unique `order_id`, `payment_id`, `idempotency_key`, `pi_a2u_payment_id`, `payout_txid`, `network_environment IN ('TESTNET', 'MAINNET')`, and explicit `A2U_DISABLED_PENDING_ELIGIBILITY` / `UNPAID_LEDGER_ACCRUED` non-custodial tracking).

## Monetary Storage Standard
All financial values use `INTEGER` stroops (`1 Pi = 10,000,000 stroops`, 7 decimal places). Binary floating-point types (`REAL`, `FLOAT`, `DOUBLE`) are strictly prohibited for money.

## Entity Groups
- **Identity & Auth**: `users`, `sessions`, `password_reset_tokens`, `buyer_profiles`, `webauthn_credentials`, `webauthn_challenges`
- **Merchants & Stores**: `merchants`, `merchant_verifications`, `merchant_stores`, `api_credentials`, `webhook_endpoints`, `webhook_events`
- **Catalog & Matching**: `categories`, `products`, `services`, `inventory`, `purchase_requests`, `seller_offers`, `matches`
- **Orders & Payments**: `orders`, `order_items`, `payments`, `payment_events`, `transactions`, `commissions`, `seller_payouts`, `idempotency_keys`
- **Billing & Protection**: `subscriptions`, `invoices`, `refunds`, `disputes`, `reviews`, `favorite_wallets`, `payment_notes`
- **Governance, AI & Audit**: `notifications`, `audit_logs`, `risk_events`, `admin_actions`, `system_settings`, `ai_conversations`, `ai_messages`, `schema_migrations`
