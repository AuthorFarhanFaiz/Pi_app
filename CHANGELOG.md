# Changelog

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
