# Database Schema

Defined in `database/migrations/001_initial_schema.sql` with `PRAGMA foreign_keys = ON` and SQLite WAL mode.

## Monetary Storage Standard
All financial values use `INTEGER` stroops (`1 Pi = 10,000,000 stroops`, 7 decimal places). Binary floating-point types (`REAL`, `FLOAT`, `DOUBLE`) are strictly prohibited for money.

## Entity Groups
- **Identity & Auth**: `users`, `sessions`, `buyer_profiles`
- **Merchants & Stores**: `merchants`, `merchant_verifications`, `merchant_stores`, `api_credentials`, `webhook_endpoints`, `webhook_events`
- **Catalog & Matching**: `categories`, `products`, `services`, `inventory`, `purchase_requests`, `seller_offers`, `matches`
- **Orders & Payments**: `orders`, `order_items`, `payments`, `payment_events`, `transactions`, `commissions`, `idempotency_keys`
- **Billing & Protection**: `subscriptions`, `invoices`, `refunds`, `disputes`, `reviews`
- **Governance & Audit**: `notifications`, `audit_logs`, `risk_events`, `admin_actions`, `system_settings`, `schema_migrations`
