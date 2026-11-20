# System Architecture — PI TRADE CONNECT

## Modular Monolith Rationale
PI TRADE CONNECT uses a TypeScript/Node.js modular monolith (`apps/api/`, `packages/*`, `src/`) paired with an independently installable PHP WooCommerce plugin (`integrations/woocommerce/`). This avoids distributed network failure modes during atomic payment state transitions while keeping payment-core, security, matching-engine, and integration adapters cleanly decoupled.

## Directory Layout
- `apps/api/src/`: Express REST API (`/api/v1/*`), security middleware, webhook dispatcher.
- `packages/payment-core/`: Decimal-safe stroops math, commission engine, payment state machine, Pi Platform API v2 client, SQLite WAL database & migration runner.
- `packages/security/`: `scrypt` password hashing, API key generation/hashing, HMAC-SHA256 verification, TOTP MFA, transaction risk engine.
- `packages/matching-engine/`: Genuine Buyer Purchase Request <-> Seller Listing matching logic.
- `integrations/woocommerce/`: Self-contained WordPress plugin (`WC_Payment_Gateway`, Blocks support, HPOS, webhook handler).
- `integrations/sdk/`: Standalone TypeScript/JS and PHP 8.1+ SDKs.
- `database/migrations/`: Normalized relational SQL migrations.
