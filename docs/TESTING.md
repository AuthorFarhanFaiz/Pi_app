# Testing Guide

PI TRADE CONNECT uses Vitest across four automated verification layers:

1. **Unit Tests (`tests/unit/`)**:
   - Exact decimal-to-stroops math and microtransaction commission bounds
   - Payment state machine transitions (`PENDING -> APPROVED -> COMPLETED`)
   - Buyer–seller matching engine scoring & filters
2. **Integration Tests (`tests/integration/`)**:
   - Full 3-phase Testnet payment lifecycle (`orders` -> `payments/create` -> `approve` -> `complete`)
   - Idempotent duplicate callback handling
   - HMAC-SHA256 webhook signature verification
3. **Security & Auth Recovery Tests (`tests/security/`)**:
   - CSRF validation failure on cookie mutations without `X-CSRF-Token`
   - Unauthorized merchant/admin RBAC blocking & SQL injection payload neutralization
   - `txid` reuse & payment amount spoofing prevention
   - Password confirmation mismatch, forgot/reset token flow (`confirmPassword` + `emailDeliveryConfigured`), TOTP 2FA replay protection & single-use recovery codes
   - WebAuthn ES256 passkey assertion verification, UTC lockout timestamps, and `mfaChallengeToken` second-factor completion
   - Official Pi OAuth (`https://accounts.pinet.com/oauth/authorize`, `username wallet_address`), Pi Browser `POST /api/v1/auth/pi-sdk-login`, pre-`0011` D1 schema resilience, and production fail-closed `CREDENTIAL_ENCRYPTION_KEY`
   - Secret scan verification (`npm run security:scan`)
4. **End-to-End Tests (`tests/e2e/`)**:
   - Merchant registration -> email verification -> store connection -> product publish -> buyer purchase -> Pi Testnet completion -> merchant revenue & commission report

Run the full verification suite:
```bash
npm run lint
npm test
npm run security:scan
npm run env:check
npm run build
npx wrangler deploy --dry-run
```
