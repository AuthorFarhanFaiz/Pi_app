# Changelog

## [1.0.1] - 2026-11-21
### Security & Reliability Hardening
- **Per-Endpoint Encrypted Webhook HMAC Signing (`migration 006`)**: Encrypted each endpoint's `whsec_*` secret via AES-256-GCM at creation and decrypted during outbound dispatch so WooCommerce/merchant webhook verification matches the issued secret.
- **Pi Network Client & Reconciliation**: Added bounded exponential retry with jitter on transient HTTP 429/5xx failures, live DTO `identifier`/`amount`/`txid`/`network` verification on `/payments/complete`, trailing 30-day volume discount calculation, and `POST /api/v1/payments/:piPaymentId/reconcile`.
- **Authorization & IDOR Fixes**: Enforced buyer ownership on `POST /payments/reviews`, listing ownership and validation on `POST /commerce/seller-offers`, merchant API key scoping across payment endpoints, `SUSPENDED`/`REJECTED` merchant blocking in Risk Engine, strict schema validation in `PATCH /admin/settings`, and PII filtering on unauthenticated order/payment lookups.
- **WooCommerce Plugin Hardening**: Removed `.example` fallback URL, added HTTPS enforcement for `MAINNET` settings validation, added admin configuration notices, enforced `orderKey` + `needs_payment()` checks across checkout AJAX handlers, strengthened webhook timestamp/amount/order binding, and aligned plugin license headers to `GPL-3.0-or-later`.
- **Dependency Hygiene**: Removed unused `archiver` dependency from `package.json`.

## [1.0.0] - 2026-11-20
### Added
- Full modular monolith backend (`apps/api/`) with Express, Helmet CSP, CORS, rate limiting, CSRF, and RBAC.
- Normalized 30+ table relational schema (`database/migrations/001_initial_schema.sql`) using integer stroops (no binary floating-point financial storage).
- Official Pi Platform API v2 client (`packages/payment-core/src/pi-network-client.ts`) and Testnet Sandbox harness.
- Configurable decimal-safe Commission Engine (`packages/payment-core/src/commission-engine.ts`).
- Genuine Buyer–Seller Matching Engine (`packages/matching-engine/src/matcher.ts`).
- Installable WordPress/WooCommerce Payment Gateway Plugin (`integrations/woocommerce/`) with HPOS and Checkout Blocks support.
- JavaScript/TypeScript and PHP 8.1+ Merchant SDKs (`integrations/sdk/`).
- Complete 18-view React dark UI (`src/`).
- Automated unit, integration, security, and E2E test suite (`tests/`).
