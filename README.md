# TRADE CONNECT PI

**Merchant-First Global Commerce & Pi Payment Integration Platform (Cloudflare Workers + D1)**

- **GitHub Repository**: `https://github.com/AuthorFarhanFaiz/Pi_app`
- **Production Domain Target**: `https://pi-trade-connect.site` (Mainnet deployment pending Pi Developer Portal approval & Business KYB)
- **Active Testnet Deployment**: `https://testnet.pi-trade-connect.site` (`PI_NETWORK_MODE = "testnet_live"`, `PI_APP_ID = "trade-connect-pi-bcay"`)
- **Cloudflare Worker**: `pi-app`

---

## Overview

**TRADE CONNECT PI** connects merchants, existing WooCommerce/Shopify/API stores, independent sellers, and Pi Network buyers into a unified in-app commerce workflow without forcing customers out to external store checkouts:

```text
Existing Merchant Store (WooCommerce / Shopify / Custom API / CSV / Manual)
  -> MerchantConnector & Synchronization Engine (Import, Delta Webhooks, Retries)
  -> Unified In-App Catalog (SKU, Variants, Attributes, Stock Status)
  -> Persistent In-App Shopping Cart & Multi-Merchant Checkout (Atomic Stock Holds)
  -> Server-Verified Pi SDK v2 3-Phase Payment (Approve -> Complete -> Reconcile)
  -> Seller Settlement Ledger & Order Lifecycle (Shipments, Tracking, Returns, Refund Tracking)
```

### Core Platform Modules
- **Frontend SPA (`src/`)**: Mobile-first React + TypeScript + Tailwind CSS storefront with Light Paper (default) + Dark Obsidian theme (`ptc_theme`), unified catalog search/category/availability filters, variant selector, slide-over `CartDrawer` (`CartProvider`), sequential multi-merchant checkout queue, buyer order tracking timeline & return request modal, 9-section Merchant Studio (including CSV dry-run/bulk importer, storefront connector sync/retry console, order lifecycle/shipment editor, and return/RMA decisions), and tabbed Admin Control Panel.
- **Cloudflare Workers Edge API (`apps/worker/src/`)**: TypeScript + Hono REST API (`/api/v1/*`) backed by Cloudflare D1 (`DB`, isolated `pi-app-preview-db` preview binding), optional KV (`KV_STORE`), optional R2 (`STORAGE_BUCKET`), Cron maintenance triggers (`scheduled()`, including stale payment expiry and expired inventory reservation release), and Queue consumer (`queue()`).
- **Express Local Parity API (`apps/api/src/`)**: Node + Express + `better-sqlite3` mirror preserving full API and transactional parity on port `3000` (`server.ts`).
- **Database Schema (`database/d1/migrations/` & `database/migrations/`)**: D1 migrations `database/d1/migrations/0001..0015_*.sql` plus a separately maintained local SQLite migration set in `database/migrations/` with integer stroops financial precision (`1 Pi = 10,000,000 stroops`), `shopping_carts`, `cart_items`, `inventory_reservations`, `merchant_store_connectors`, `synchronization_jobs`, `order_shipments`, `order_timeline_events`, `return_requests`, `seller_payouts`, and immutable `audit_logs` triggers.
- **Shared Commerce & Lifecycle Core (`packages/shared/src/`, `packages/payment-core/`)**: Standardized `MerchantConnector` adapters (`WooCommerceConnector`, `ShopifyConnector`, `CustomApiOrFeedConnector`), SSRF target guard, CSV parser, validated 19-stage `OrderLifecycleStage` state machine, decimal-safe stroops math (`decimal.js`), commission engine, and 3-phase Pi payment state machine.
- **Security & Risk Engine (`apps/worker/src/crypto.ts`, `packages/security/`)**: Web Crypto `PBKDF2-SHA256` (+ legacy `scrypt` verification), AES-256-GCM credential/secret encryption (`v1.`), HMAC-signed webhooks (`X-PTC-Timestamp`, `X-PTC-Signature`), WebAuthn passkeys, TOTP 2FA with replay protection & recovery codes, CSRF, RBAC, and risk scoring.

---

## Quick Start

### Local Development
```bash
npm install
cp .env.example .env
npm run db:migrate
npm run dev
```
Open `http://localhost:3000`.

### Quality & Verification Commands
```bash
npm run lint
npm test
npm run security:scan
npm run env:check
npm run build
npm run worker:dry-run
```

---

## Documentation Suite
1. [Project Overview (README.md)](README.md)
2. [System Architecture](docs/ARCHITECTURE.md)
3. [Pi Network Integration](docs/PI_INTEGRATION.md) (and [Pi Testnet Onboarding Details](docs/PI_NETWORK_INTEGRATION.md))
4. [Merchant Integration Architecture](docs/MERCHANT_INTEGRATION.md)
5. [Inventory Synchronization](docs/INVENTORY_SYNC.md)
6. [Order Lifecycle & Returns](docs/ORDER_LIFECYCLE.md)
7. [Security Policy & Controls](SECURITY.md)
8. [Deployment & Environments](docs/DEPLOYMENT.md)
9. [Testing & Verification](docs/TESTING.md)
10. [Pi Next Hackathon Compliance](docs/HACKATHON_COMPLIANCE.md)
11. [External Blockers & Dependencies](docs/BLOCKERS.md)
12. [Release Notes](docs/RELEASE_NOTES.md)

Additional reference docs: [Known Limitations](docs/KNOWN_LIMITATIONS.md), [Testnet Submission Readiness](docs/TESTNET_SUBMISSION_READINESS.md), [API Reference](docs/API_REFERENCE.md), [Database Schema](docs/DATABASE_SCHEMA.md).

## License
- **Core Platform, Frontend & SDKs**: Apache License 2.0 (`LICENSE`)
- **WooCommerce Plugin (`integrations/woocommerce/`)**: GPL-3.0-or-later (`integrations/woocommerce/LICENSE.txt`)
