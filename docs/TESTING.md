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
3. **Security Tests (`tests/security/`)**:
   - CSRF validation failure on cookie mutations without `X-CSRF-Token`
   - Unauthorized merchant/admin RBAC blocking
   - SQL injection payload neutralization
   - `txid` reuse & payment amount spoofing prevention
   - Secret scan verification (`npm run security:scan`)
4. **End-to-End Tests (`tests/e2e/`)**:
   - Merchant registration -> email verification -> store connection -> product publish -> buyer purchase -> Pi Testnet completion -> merchant revenue & commission report

Run the full suite:
```bash
npm test
npm run security:scan
npm run lint
npm run build
```
