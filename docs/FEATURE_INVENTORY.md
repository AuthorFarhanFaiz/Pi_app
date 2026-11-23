# TRADE CONNECT PI — Complete Feature Inventory

This inventory documents verified production features implemented across the React frontend (`src/`) and Cloudflare Workers/D1 backend (`apps/worker/`).

## 1. Discovery, Storefronts & Marketplace
- **Multi-Route SPA Router (`src/lib/router.ts`)**: Canonical routes plus friendly aliases (`/categories`, `/orders`, `/wallet`, `/business`, `/sell`, `/marketplace?cat=<id>`) with custom `NotFoundPage`.
- **Live Catalog (`GET /api/v1/commerce/listings`, `GET /api/v1/commerce/categories`)**: Real D1-backed products and services filterable by keyword, category, item type (`PRODUCT | SERVICE`), and price sort, with interactive inspection modal and quantity selection.
- **Buyer–Seller Matching (`GET|POST /api/v1/commerce/buyer-requests`, `POST /api/v1/commerce/seller-offers`, `POST /api/v1/commerce/offers/:id/accept`)**: Shoppers post requests; merchants submit quotes; shoppers accept offers directly into checkout.

## 2. Payments & Pi Network Integration
- **3-Phase Server-Verified Checkout (`/api/v1/payments/create`, `/approve`, `/complete`, `/cancel`)**: Exact integer stroops calculations via `decimal.js`, webhook delivery, and commission settlement. Never marks orders `PAID` prior to server verification.
- **Environment Separation**: Clean isolation between `testnet_sandbox`, `testnet_live` (real Pi Portal Testnet with `PI_API_KEY`), and gated `mainnet`.
- **High-Value Biometric Step-Up**: Transactions `>= 100 Pi` enforce WebAuthn passkey step-up (`WEBAUTHN_STEP_UP_REQUIRED`).
- **Safety Gates**: `ENABLE_CUSTODIAL_A2U_PAYOUTS` and `ENABLE_HIGH_VALUE_PAYMENTS` locked `false` by default compliance policy.

## 3. Shopper Tools
- **Order History & Analytics (`TransactionHistoryPage`)**: Responsive mobile cards, desktop sortable/groupable table, `TransactionSummaryDashboard` metrics, Privacy Mode blur masks, QR link scanner, CSV/PDF date-range receipt downloads, private notes, favorite sellers bookmarking, refund requests, dispute submission, and verified purchase reviews (`POST /api/v1/payments/reviews`).
- **Recurring Subscriptions & Invoices (`GET|POST /api/v1/payments/invoices/*`)**: View and pay merchant-issued Pi invoices.

## 4. Merchant Tools
- **Dual Product & Service Publisher (`POST /api/v1/merchants/products`, `/services`)** with category selector, discounts, and regional coverage.
- **5-Step Store Readiness Checklist & Plan Upgrade Selector (`POST /api/v1/merchants/subscription`)**.
- **Developer Tools**: Merchant API keys (`GET|POST|DELETE /api/v1/merchants/api-keys`), HMAC-signed outbound webhooks with test dispatch, and downloadable WooCommerce HPOS/Blocks plugin ZIP.
- **Billing & Payout Tools**: Recurring plans, shopper invoice creation, saved Pi wallet recipients, and merchant-scoped CSV audit exports.

## 5. Authentication, Security & Admin Governance
- **Auth & Sessions**: Email/password (`PBKDF2-SHA256`), email verification, Pi Browser identity linking, mandatory Merchant TOTP 2FA, WebAuthn biometric passkeys, active session revocation, password rotation, HMAC-signed guest checkout authorization (`X-Guest-Checkout-Token`), URL scheme sanitization, and configurable idle logout (`IdleSessionManager`).
- **Admin & Super Admin Governance (`/admin`)**: Sole verified Super Admin identity (`author.farhanfaiz@gmail.com`) with MFA & per-action step-up verification (`mfaCode` / `reauthPassword` / WebAuthn), User Governance role management (`BUYER <-> ADMIN` with session revocation), Merchant KYB queue, dispute arbitration, system compliance switches with audit reasons and confirmation dialogs, live Pi API connectivity probe, and SHA-256 hash-chained audit logs.
