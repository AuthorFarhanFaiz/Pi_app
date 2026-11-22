# PI TRADE CONNECT

**Global Buyer–Seller Commerce & Pi Payment Integration Network (Cloudflare Workers + D1)**

Repository: `https://github.com/AuthorFarhanFaiz/Pi_app`  
Production URL: `https://pi-app.farhanfaiz-author.workers.dev/`

## Overview

PI TRADE CONNECT connects e-commerce merchants, WooCommerce stores, service providers, and B2B platforms to authorized Pi Network payments on unified Cloudflare edge infrastructure.

### Core Modules
- **Edge Backend API (`apps/worker/`)**: TypeScript + Hono REST API (`/api/v1/*`) on Cloudflare Workers with Cloudflare D1 (`DB`), optional KV rate-limiting/caching (`KV_STORE`), optional R2 deliverable storage (`STORAGE_BUCKET`), Cron maintenance triggers (`scheduled()`), and Queue webhook retries (`queue()`).
- **Cloudflare D1 Schema (`database/d1/migrations/`)**: Versioned SQL migrations (`0001..0007_*.sql`) using exact integer stroops + `decimal.js`, foreign keys, and immutable `audit_logs` hash-chain triggers.
- **WooCommerce Gateway Plugin (`integrations/woocommerce/`)**: Independently installable WordPress/WooCommerce payment plugin with HPOS & Checkout Blocks compatibility.
- **Pi Payment Core (`packages/payment-core/`)**: Official Pi Platform API v2 (`https://api.minepi.com/v2`) 3-phase lifecycle (`PENDING -> APPROVED -> COMPLETED`), commission engine, and strict state machine.
- **Buyer–Seller Matching Engine (`packages/matching-engine/`)**: Matches genuine purchase requests against verified merchant inventory (zero synthetic listings or fake volume).
- **Security & Risk Engine (`apps/worker/src/crypto.ts`, `packages/security/`)**: Web Crypto `PBKDF2-SHA256` (plus legacy `scrypt` verification), AES-256-GCM credential encryption, WebAuthn biometric passkeys, TOTP MFA, CSRF protection, RBAC, HMAC replay protection, and transaction risk gating.

## Quick Start

### Local AI Studio / Node Preview
```bash
npm install
cp .env.example .env
npm run db:migrate
npm run dev
```
Open `http://localhost:3000`.

### Cloudflare Workers + D1 Verification & Deployment
```bash
npm run d1:migrate:local
npm run lint
npm test
npm run security:scan
npm run build
npm run worker:dry-run
```
See `docs/DEPLOYMENT.md` and `docs/ENVIRONMENT_VARIABLES.md` for provisioning Cloudflare D1, secrets (`wrangler secret put`), KV/R2, and deploying to production.

## License
- **Core Platform, Frontend, & SDKs**: Apache License 2.0 (`LICENSE`)
- **WooCommerce Plugin (`integrations/woocommerce/`)**: GPL-3.0-or-later (`integrations/woocommerce/LICENSE.txt`)
