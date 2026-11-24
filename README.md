# TRADE CONNECT PI

**Global Buyer–Seller Commerce & Pi Payment Integration Network (Cloudflare Workers + D1)**

- Repository: `https://github.com/AuthorFarhanFaiz/Pi_app`
- Testnet URL: `https://testnet.pi-trade-connect.site/`
- Pi App Slug: `trade-connect-pi-bcay`

---

## Overview

**TRADE CONNECT PI** connects shoppers, independent businesses, WooCommerce stores, and service providers using authorized Pi Network checkout flows on unified Cloudflare edge infrastructure.

### Core Modules
- **Frontend SPA (`src/`)**: Modular React + TypeScript + Tailwind CSS storefront, shopper wallet/orders portal, 9-section Merchant Studio, and tabbed Admin Control Panel with mobile bottom navigation (`MobileBottomNav`), Privacy Mode masking, WebAuthn biometric step-up, and QR scanning.
- **Edge Backend API (`apps/worker/`)**: TypeScript + Hono REST API (`/api/v1/*`) on Cloudflare Workers with Cloudflare D1 (`DB`), optional KV rate-limiting/caching (`KV_STORE`), optional R2 deliverable storage (`STORAGE_BUCKET`), Cron maintenance triggers (`scheduled()`), and Queue webhook retries (`queue()`).
- **Cloudflare D1 Schema (`database/d1/migrations/`)**: Versioned SQL migrations (`0001..0010_*.sql`) using exact integer stroops + `decimal.js`, nullable Pi OAuth buyer identity, foreign keys, single-Super-Admin uniqueness enforcement, duplicate ledger guards, crash-safe payment settlement tracking, AI conversation history, and immutable `audit_logs` hash-chain triggers.
- **TRADE CONNECT AI (`packages/ai-core/`, `/api/v1/ai/*`)**: Strictly read-only, role-aware, provider-independent AI commerce intelligence assistant with 10 verified platform knowledge domains, bounded input length guards, outbound secret redaction, user-owned D1 conversation history, and server-side Gemini / OpenAI-compatible gateway.
- **WooCommerce Gateway Plugin (`integrations/woocommerce/`)**: Independently installable WordPress/WooCommerce payment plugin with HPOS & Checkout Blocks compatibility.
- **Pi Payment Core (`packages/payment-core/`)**: Official Pi Platform API v2 (`https://api.minepi.com/v2`) 3-phase lifecycle (`PENDING -> APPROVED -> COMPLETED`), atomic inventory & payment settlement guards, commission engine, and strict state machine.
- **Security & Risk Engine (`apps/worker/src/crypto.ts`, `packages/security/`)**: Web Crypto `PBKDF2-SHA256`, AES-256-GCM credential encryption, HMAC guest checkout tokens (`X-Guest-Checkout-Token`), WebAuthn biometric passkeys, TOTP MFA, Super Admin step-up governance (`author.farhanfaiz@gmail.com`), CSRF protection, RBAC, URL scheme validation, and transaction risk gating.

---

## Quick Start

### Local Development Preview
```bash
npm install
cp .env.example .env
npm run db:migrate
npm run dev
```
Open `http://localhost:3000`.

### Full Quality & Cloudflare Verification
```bash
bun install --frozen-lockfile
npm run d1:migrate:local
npm run lint
npm test
npm run security:scan
npm run build
npm run worker:dry-run
```

---

## Documentation
- [TRADE CONNECT AI Architecture](docs/TRADE_CONNECT_AI_ARCHITECTURE.md)
- [User Overview Guide](docs/USER_GUIDE.md)
- [Buyer (Shopper) Guide](docs/BUYER_GUIDE.md)
- [Merchant (Seller) Guide](docs/MERCHANT_GUIDE.md)
- [Administrator Guide](docs/ADMIN_GUIDE.md)
- [Design System](docs/DESIGN_SYSTEM.md)
- [Feature Inventory](docs/FEATURE_INVENTORY.md)
- [Known Limitations](docs/KNOWN_LIMITATIONS.md)
- [Deployment Guide](docs/DEPLOYMENT.md)
- [Environment Variables](docs/ENVIRONMENT_VARIABLES.md)
- [API Reference](docs/API_REFERENCE.md)

## License
- **Core Platform, Frontend, & SDKs**: Apache License 2.0 (`LICENSE`)
- **WooCommerce Plugin (`integrations/woocommerce/`)**: GPL-3.0-or-later (`integrations/woocommerce/LICENSE.txt`)
