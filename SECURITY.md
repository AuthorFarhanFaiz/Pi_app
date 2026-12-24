# Security Policy & Operational Controls — TRADE CONNECT PI

## 1. Authentication & Session Security
- **Password Hashing**: Web Crypto `PBKDF2-SHA256` on Cloudflare Workers with legacy Node `scrypt` (`N=16384, r=8, p=1`) cross-verification and constant-time comparison.
- **MFA / 2FA & Passkeys**: AES-256-GCM staged TOTP secrets (`v1.<iv>.<tag>.<ct>`), 30-second step-replay rejection (`MFA_CODE_REPLAYED`), 10 single-use CSPRNG recovery codes stored SHA-256 hashed, and ES256 WebAuthn passkeys aligned with `WEBAUTHN_RP_ID` / `WEBAUTHN_ORIGIN`.
- **Sessions & CSRF**: HttpOnly `SameSite=Lax` cookies (`SameSite=None; Secure` where cross-site HTTPS Pi Browser requires it) paired with `X-CSRF-Token` validation on state-changing routes and HMAC-bound `X-Guest-Checkout-Token` for guest checkout.
- **Pi OAuth & SDK Identity**: Single-use HMAC state validation on `/api/v1/auth/pi-oauth/*`, server-side `/v2/me` verification on `/api/v1/auth/pi-sdk-login`, and step-up re-authentication before linking Pi identities.

## 2. Payment, Inventory & Settlement Integrity
- **Server-Side Pricing & Totals**: Client-submitted totals and arbitrary statuses are never trusted; all unit prices, variant prices, discounts, service fees, and totals are calculated server-side in integer stroops (`1 Pi = 10,000,000 stroops`).
- **3-Phase Payment Verification**: `create -> approve -> complete` enforces linked `users.pi_uid === dto.user_uid`, `dto.metadata.orderId === order.id`, exact stroops amount parity, active network (`Pi Testnet` vs `Pi Network`), and unique `txid` consumption.
- **Atomic Stock Protection**: `POST /api/v1/commerce/orders/checkout-cart` uses conditional SQL inventory updates (`WHERE quantity_available >= ?`) + time-bounded `inventory_reservations` holds (30-minute expiry released on cancellation or via Worker Cron). Single-item checkout re-checks stock and atomically decrements at `/payments/complete`.
- **Financial Safety Gates**: `ENABLE_HIGH_VALUE_PAYMENTS="false"` and `ENABLE_CUSTODIAL_A2U_PAYOUTS="false"` remain locked by default; refunds transition honestly through `REFUND_PENDING` and only mark `REFUNDED` once a verified TXID is attached.

## 3. Merchant Connector & Webhook Security
- **Credential Encryption**: Merchant API keys/secrets and connector webhook secrets are encrypted at rest with AES-256-GCM (`CREDENTIAL_ENCRYPTION_KEY`) and never returned in plaintext after creation/rotation.
- **SSRF Protection**: `isAllowedConnectorTargetUrl()` blocks private IPv4/IPv6 ranges, localhost, `.local`/`.internal` hostnames, credentials in URLs, and non-HTTPS endpoints in production.
- **Inbound Connector Webhook Verification**: `POST /api/v1/merchants/stores/:id/connector-webhook` verifies `X-PTC-Timestamp` (300-second replay window) and `X-PTC-Signature` (`sha256=<HMAC>`) against the per-store encrypted webhook secret before touching catalog inventory.
- **Outbound Merchant Webhooks**: Signed per-endpoint with `X-PTC-Timestamp` + `X-PTC-Signature` and delivered via Queue/Cron retries with strict failure reporting.

## 4. Data & Code Hygiene
- **Parameterized Queries**: 100% prepared statements across Cloudflare D1 (`DB`) and `better-sqlite3`; zero dynamic SQL concatenation.
- **Immutable Audit Trail**: `audit_logs` uses cryptographic chaining and SQLite/D1 triggers to block mutation/deletion.
- **Secret Handling**: `scripts/security-scan.ts` scans the codebase for leaked secrets or private keys; private env vars (`PI_API_KEY`, `CREDENTIAL_ENCRYPTION_KEY`, etc.) are never exposed to `VITE_*` client bundles.

## Reporting Vulnerabilities
Do not open public GitHub issues for security vulnerabilities. Report directly to the repository owner via private security advisory channels.
