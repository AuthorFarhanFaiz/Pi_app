# Testing & Verification Guide — TRADE CONNECT PI

TRADE CONNECT PI uses Vitest (`22` test files; exact test totals are reported by each CI run) across four verification layers plus static TypeScript, secret scan, environment audit, Vite build, and Wrangler dry-run checks:

## 1. Test Layers
1. **Unit Tests (`tests/unit/`)**:
   - `payment-core.test.ts`: Exact decimal-to-stroops math and microtransaction commission bounds.
   - `order-lifecycle.test.ts`: Validated 19-stage `OrderLifecycleStage` transition rules, terminal locks, legacy status mapping, and 30-day return eligibility window.
   - `merchant-connector.test.ts`: CSV parser (`parseCsvCatalogItems`), availability derivation (`deriveAvailabilityStatus`), SSRF URL guard (`isAllowedConnectorTargetUrl`), WooCommerce/Shopify payload adapters, and connector sync status summaries.
   - `router-and-api-guard.test.ts`: SPA route guards and API 404 boundaries.
   - `ux-helpers.test.ts`: Pi Browser vs desktop browser detection, incomplete payment queue handling, and post-login queue flushing.
2. **Integration Tests (`tests/integration/`)**:
   - `commerce-sync-lifecycle.test.ts`: End-to-end **Worker D1 + Express SQLite parity** for CSV dry-run/bulk import (`UPDATE` & `SKIP`), HMAC-signed inbound webhook delta sync, bounded retries (`max_retries = 3` -> `409 RETRY_LIMIT_REACHED`), multi-merchant persistent cart (`cart.itemCount`), guest-to-user cart merging, oversell prevention (`409 INSUFFICIENT_INVENTORY`), atomic `inventory_reservations` holds & commit on `/payments/complete`, order lifecycle/shipment updates, chronological timeline events, return requests (`REQUESTED -> REFUND_LINKED / REFUND_PENDING`), and Admin overview monitoring.
   - `payment-lifecycle.test.ts`: Full 3-phase Testnet payment lifecycle (`orders` -> `create` -> `approve` -> `complete`) + live Pi DTO validation + reconciliation.
   - `worker-d1.test.ts`: Web Crypto / Node crypto parity, MFA, WooCommerce payment, audit chain, R2 handling, and Cron maintenance.
   - `env-and-live-pi-config.test.ts`: Secret decoupling, sandbox/live mode guards, and Pi API host probing.
   - `ai-assistant.test.ts`: TRADE CONNECT AI knowledge base, RBAC isolation, and prompt sanitization.
3. **Security & Regression Suites (`tests/security/`)**:
   - `security-controls.test.ts`, `phase1-4-remediation.test.ts`, `auth-recovery-and-passkey-regression.test.ts`, `testnet-completion-regression.test.ts`, `testnet-readiness-e2e.test.ts`, `master-finalization-regression.test.ts`: CSRF, RBAC, IDOR, `txid` reuse, SSRF, TOTP replay & recovery codes, WebAuthn passkeys, Pi OAuth / SDK login, non-destructive D1 migrations (`0001..0015`), `seller_payouts`, and fail-closed production secrets.
4. **End-to-End Tests (`tests/e2e/`)**:
   - `merchant-buyer-flow.test.ts`: Merchant onboarding -> verification -> store connection -> product publish -> buyer purchase -> Testnet settlement ledger.

## 2. Verification Commands
```bash
npm run lint          # TypeScript check (web tsconfig.json + worker tsconfig.worker.json)
npm test              # Vitest full suite (17 files, 91 tests)
npm run security:scan # Static secret & credential leak scan
npm run env:check     # Secret-free runtime configuration audit
npm run build         # Vite production SPA bundle
npm run worker:dry-run # Cloudflare Wrangler bundle & binding verification
```
