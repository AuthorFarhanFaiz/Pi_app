# Database Schema

Defined across `database/d1/migrations/0001..0009_*.sql` (and mirrored in `database/migrations/0001..0009_*.sql`) with `PRAGMA foreign_keys = ON` and SQLite WAL mode for local Express preview.

## Integrity & Concurrency Guards (Migration `0009`)
- `idx_single_super_admin`: Unique partial index on `users(role) WHERE role = 'SUPER_ADMIN'` preventing duplicate Super Admin rows at the database layer.
- `idx_transactions_payment_type_unique`: Unique composite index on `transactions(payment_id, transaction_type)` guaranteeing no duplicate `SALE` or ledger entries per payment.
- `inventory.quantity_available CHECK (quantity_available >= 0)`: Atomic conditional updates rollback oversell attempts without clamping.
- `idx_orders_buyer_email` & `idx_payments_order_status`: Indexes supporting buyer history lookups and active payment checks.

## Monetary Storage Standard
All financial values use `INTEGER` stroops (`1 Pi = 10,000,000 stroops`, 7 decimal places). Binary floating-point types (`REAL`, `FLOAT`, `DOUBLE`) are strictly prohibited for money.

## Entity Groups
- **Identity & Auth**: `users`, `sessions`, `buyer_profiles`, `webauthn_credentials`, `webauthn_challenges`
- **Merchants & Stores**: `merchants`, `merchant_verifications`, `merchant_stores`, `api_credentials`, `webhook_endpoints`, `webhook_events`
- **Catalog & Matching**: `categories`, `products`, `services`, `inventory`, `purchase_requests`, `seller_offers`, `matches`
- **Orders & Payments**: `orders`, `order_items`, `payments`, `payment_events`, `transactions`, `commissions`, `idempotency_keys`
- **Billing & Protection**: `subscriptions`, `invoices`, `refunds`, `disputes`, `reviews`, `favorite_wallets`, `payment_notes`
- **Governance, AI & Audit**: `notifications`, `audit_logs`, `risk_events`, `admin_actions`, `system_settings`, `ai_conversations`, `ai_messages`, `schema_migrations`
