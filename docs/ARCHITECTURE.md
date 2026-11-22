# System Architecture — PI TRADE CONNECT (Cloudflare-Only Edge Architecture)

## Cloudflare Workers Modular Monolith
PI TRADE CONNECT runs end-to-end on Cloudflare infrastructure (`apps/worker/`, `packages/*`, `src/`, `database/d1/migrations/`) paired with an independently installable PHP WooCommerce plugin (`integrations/woocommerce/`). Running Hono on Cloudflare Workers directly against Cloudflare D1 keeps order creation, inventory checks, commission math, and payment settlement atomic without external server hops.

## Directory Layout
- `apps/worker/src/`: Cloudflare Workers TypeScript + Hono REST API (`/api/v1/*`), KV-backed rate limiting & metrics cache, Web Crypto security primitives (`PBKDF2-SHA256` + legacy `scrypt` verification, `AES-256-GCM`, `HMAC-SHA256`, `TOTP`), R2 download route (`/downloads/*`), Cron maintenance (`scheduled()`), and Queue consumer (`queue()`).
- `database/d1/migrations/`: Versioned Cloudflare D1 relational SQL migrations (`0001..0007_*.sql`) with integer stroops financial precision and immutable `audit_logs` triggers.
- `packages/payment-core/`: Decimal-safe stroops math (`decimal.js`), commission engine, strict payment state machine.
- `packages/matching-engine/`: Genuine Buyer Purchase Request <-> Seller Listing matching logic.
- `packages/security/`: Shared risk engine & Node compatibility crypto utilities.
- `integrations/woocommerce/`: Self-contained WordPress plugin (`WC_Payment_Gateway`, Checkout Blocks support, HPOS, webhook handler).
- `integrations/sdk/`: Standalone TypeScript/JS and PHP 8.1+ SDKs.
- `scripts/export-sqlite-to-d1.ts`: Non-destructive read-only SQLite -> D1 idempotent SQL exporter.
- `apps/api/src/` & `server.ts`: Local Node/Express compatibility mirror preserved for local preview/comparison tests on port 3000.
