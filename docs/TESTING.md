# Testing Guide

TRADE CONNECT PI uses Vitest (`14` test files, `81` automated tests) across four verification layers plus static/build checks:

1. **Unit Tests (`tests/unit/`)**:
   - Exact decimal-to-stroops math and microtransaction commission bounds
   - Payment state machine transitions (`PENDING -> APPROVED -> COMPLETED`)
   - Buyer–seller matching engine scoring & filters
   - UX helpers, Pi Browser vs standard browser detection, pre-session incomplete payment queueing, and post-login queue flushing
2. **Integration Tests (`tests/integration/`)**:
   - Full 3-phase Testnet payment lifecycle (`orders` -> `payments/create` -> `approve` -> `complete`) across Express and Cloudflare Worker + D1
   - Live Pi payment DTO validation (`identifier`, `user_uid === payerPiUid`, `metadata.orderId`, exact amount tolerance, `txid`, `network`), linked `users.pi_uid` enforcement (`403 PAYER_PI_UID_MISMATCH`), cancellation, and reconciliation
   - Concurrent last-item checkout race protection (`200` + `409 INSUFFICIENT_INVENTORY`)
   - Idempotent duplicate callback handling, HMAC-SHA256 webhook signature verification, and Worker preview origin CORS scoping (`ENVIRONMENT=preview` vs `production`)
3. **Security & Auth Recovery Tests (`tests/security/`)**:
   - CSRF validation failure on cookie mutations without `X-CSRF-Token`
   - Unauthorized merchant/admin RBAC blocking & SQL injection payload neutralization
   - `txid` reuse & payment amount spoofing prevention
   - Password confirmation mismatch, forgot/reset token flow (`confirmPassword` + `emailDeliveryConfigured`), TOTP 2FA replay protection & single-use recovery codes
   - WebAuthn ES256 passkey assertion verification, UTC lockout timestamps, and `mfaChallengeToken` second-factor completion
   - Official Pi OAuth (`https://accounts.pinet.com/oauth/authorize`, `username wallet_address`), Pi Browser `POST /api/v1/auth/pi-sdk-login` (`/v2/me` validation + UID matching), pre-`0012` D1 schema resilience, and production fail-closed secret checks
   - Static secret scan (`npm run security:scan`)
4. **End-to-End Tests (`tests/e2e/`)**:
   - Merchant registration -> email verification -> store connection -> product publish -> buyer purchase -> Pi Testnet completion -> merchant revenue & accrued payout ledger reporting

Run the full verification suite:
```bash
npm run lint
npm test
npm run security:scan
npm run env:check
npm run build
npm run worker:dry-run
npm audit --omit=dev
```
