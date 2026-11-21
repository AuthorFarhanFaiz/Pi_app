# PI TRADE CONNECT

**Global Buyer–Seller Commerce & Pi Payment Integration Network**

Repository: `https://github.com/AuthorFarhanFaiz/pi-trade-connect`

## Overview

PI TRADE CONNECT connects existing e-commerce merchants, WooCommerce stores, service providers, and B2B platforms to authorized Pi Network payments without requiring merchants or platform operators to build an isolated user base from scratch.

### Core Modules
- **Merchant Portal & REST API (`apps/api/`)**: Merchant registration, KYB workflow, store connectors, API credential management (SHA-256 hashed), HMAC-SHA256 webhooks, revenue/fee ledgers, and MFA.
- **WooCommerce Gateway Plugin (`integrations/woocommerce/`)**: Independently installable WordPress/WooCommerce payment plugin with HPOS & Checkout Blocks compatibility.
- **Pi Payment Core (`packages/payment-core/`)**: Official Pi Platform API v2 (`https://api.minepi.com/v2`) 3-phase lifecycle (`PENDING -> APPROVED -> COMPLETED`), exact integer stroops + `decimal.js` commission engine, and strict state machine.
- **Buyer–Seller Matching Engine (`packages/matching-engine/`)**: Matches genuine purchase requests against verified merchant inventory (zero synthetic listings or fake volume).
- **Security & Risk Engine (`packages/security/`)**: Memory-hard `scrypt` password hashing, CSRF protection, RBAC, HMAC replay protection, transaction velocity/high-value gating, and secret redaction.

## Quick Start (Testnet Sandbox)

```bash
npm install
cp .env.example .env
npm run db:migrate
npm run dev
```

Open `http://localhost:3000`.

## Selected Technology Stack
- **Backend**: TypeScript + Node.js + Express modular monolith (`apps/api/` + `packages/`) — typed APIs, strict validation (`zod`), single deployable artifact with clean domain separation.
- **Database**: Relational SQLite (`better-sqlite3` with WAL mode, `PRAGMA foreign_keys = ON`, and integer stroops storage) — zero external daemon friction in development and deterministic ACID transactions, cleanly portable to PostgreSQL via SQL migrations.
- **Frontend**: React 19 + Vite + Tailwind CSS v4 (`src/`).
- **WooCommerce Plugin**: Native PHP 8.1+ `WC_Payment_Gateway` + WordPress HTTP API (`integrations/woocommerce/`).

See `docs/` for complete installation, Pi Network feasibility analysis, security controls, API reference, and deployment instructions.

## License
- **Core Platform, Frontend, & SDKs**: Apache License 2.0 (`LICENSE`)
- **WooCommerce Plugin (`integrations/woocommerce/`)**: GPL-3.0-or-later (`integrations/woocommerce/LICENSE.txt`)

