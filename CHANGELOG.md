# Changelog

## [1.1.0] - 2026-11-25
### Dual Light/Dark Redesign, Auth/2FA Hardening & Testnet Readiness
- **Dual Light Paper (Default) & Dark Obsidian Theme (`src/index.css`, `src/lib/theme.tsx`)**: Added CSS semantic surface, ink, border, and accessible accent tokens (`#F7F6F2`/`#FFFFFF`/`#8A5E0B` light; `#0B0D12`/`#121620`/`#D4AF37` dark) with persistent `localStorage` (`ptc_theme`), OS preference fallback, no-flash boot script, and accessible navbar/account toggles.
- **Database Migration `0011_auth_2fa_recovery.sql` (D1 & SQLite)**: Added additive `mfa_pending_secret`, `mfa_last_used_step`, `mfa_recovery_codes_json`, `pi_linked_at` on `users` and created `password_reset_tokens`.
- **Confirm Password, Forgot/Reset Password & Hardened 2FA**:
  - Enforced server + client `confirmPassword` validation (`PASSWORD_MISMATCH`) across registration, password reset, and change-password endpoints.
  - Added single-use SHA-256 hashed 30-minute `/forgot-password` and `/reset-password` flows that clear lockout counters and revoke existing sessions.
  - Encrypted TOTP secrets at rest with AES-256-GCM (`v1.<iv>.<tag>.<ct>`), staged pending setup secrets until verification, enforced TOTP step-replay prevention (`MFA_CODE_REPLAYED`), and generated 10 single-use CSPRNG hashed recovery codes with regeneration and re-auth-gated disablement.
- **WebAuthn Passkey & Pi Identity Linking Hardening**:
  - Fixed malformed WebAuthn payload validation (`INVALID_WEBAUTHN_RESPONSE`), surfaced Pi Browser capability diagnostics and localized browser error messages (`formatWebAuthnBrowserError`), enforced two-step `MFA_REQUIRED` (`mfaChallengeToken`) completion on passkey & Pi OAuth logins, and added step-up gated `/pi-oauth/start` (`mode: 'link'`) and lockout-safe `/pi-unlink` (`CANNOT_UNLINK_LAST_AUTH_METHOD`).
- **CSP & Security Headers (`public/_headers`, Worker & Express middleware)**: Synchronized `Cross-Origin-Opener-Policy: same-origin-allow-popups` and Pi Network SDK/OAuth CSP allowlists for Pi Browser & popups without exposing private keys.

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
