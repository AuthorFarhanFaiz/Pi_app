# PI PAYMENT TEST REPORT — TRADE CONNECT PI

**Scope**: 3-Phase Pi Payment Lifecycle (`create` -> `approve` -> `complete`), Incomplete Payment Recovery (`/reconcile` & `onIncompletePaymentFound`), Concurrent Inventory Oversell Prevention, Stroops Decimal Arithmetic, Risk & High-Value Gates, WooCommerce Integration, and Testnet vs. Mainnet Boundaries

---

## 1. Payment Test Summary Matrix

| Payment Scenario / Control | Environment Tested | Result | Verification Evidence |
|---|---|---|---|
| Stroops Integer Conversion (`10^-7` Pi, `DECIMAL` half-even/half-up) & Fee Math | Unit Suite (`packages/payment-core/src/decimal-money.ts`) | **PASS** | `tests/unit/payment-core.test.ts` (6 tests): exact stroops conversion, rejects >7 decimal places, negative/NaN rejection, tiered fee BPS math |
| Payment State Machine (`PENDING` -> `APPROVED` -> `COMPLETED` / `CANCELLED` / `EXPIRED`) | Unit & Integration Suites | **PASS** | `tests/unit/payment-core.test.ts`, `tests/integration/payment-lifecycle.test.ts` |
| Order Creation (`POST /api/v1/commerce/orders`) & Signed Guest Checkout Token | Worker+D1 & Express+SQLite | **PASS** | `tests/integration/worker-d1.test.ts`, `tests/security/testnet-completion-regression.test.ts`; guest checkout requires valid `X-Guest-Checkout-Token`, unauthenticated requests blocked (`401`) |
| 3-Phase Sandbox Payment Lifecycle (`create` -> `approve` -> `complete`) | Worker+D1 & Express+SQLite (Sandbox Harness) | **PASS** | Creates `PAYMENT_CAPTURE` ledger row (`1.50%` FREE tier fee = `0.3` Pi on `20` Pi), increments merchant `completed_order_count`, marks order `PAID`, writes immutable `audit_logs` hash chain |
| Idempotency Enforcement (`Idempotency-Key`, duplicate `pi_payment_id`, duplicate `pi_txid`) | Worker+D1 & Express+SQLite | **PASS** | Replayed `Idempotency-Key` still enforces auth (`401` without token/session); duplicate `pi_payment_id` blocked (`409`); duplicate `pi_txid` on another payment blocked (`409 DUPLICATE_TXID_BLOCKED`); replaying `/complete` returns existing settled receipt without duplicate ledger `transactions` (`COUNT(*) = 1`) |
| Active Payment Conflict Guard (`ACTIVE_PAYMENT_EXISTS`) | Worker+D1 & Express+SQLite | **PASS** | Second `/payments/create` for an order with active non-expired `PENDING`/`APPROVED`/`COMPLETED` payment rejected (`409`) |
| Concurrent Inventory Deduction / Oversell Prevention | Worker+D1 & Express+SQLite (`Promise.all` on 1 unit) | **PASS** | Exactly `[200, 409]` returned across concurrent buyers; `inventory.quantity_available` stops at `0` and never drops below `0`; transaction rolled back cleanly on conflict |
| Payment Recovery Checkpoint & Reconciliation (`PI_COMPLETE_CONFIRMED` -> `SETTLED`) | Worker+D1 & Express+SQLite (`POST /api/v1/payments/:piPaymentId/reconcile`) | **PASS** | `tests/integration/payment-lifecycle.test.ts` & `apps/worker/src/routes/payments.ts`: durable `pi_completed_at` checkpoint before local settlement; `/reconcile` recovers stuck local settlements cleanly without double-charging inventory (`txid` mismatch returns `409 TXID_MISMATCH_ON_RECOVERY`) |
| Pi Browser `onIncompletePaymentFound` Handler | Client (`src/lib/pi-sdk.ts`) & `CommercePages.tsx` | **PASS** | `buildIncompletePaymentHandler()` built cleanly for `Pi.authenticate` callbacks; calls `/api/v1/payments/:piPaymentId/reconcile` or `/complete` safely when incomplete payment is reported |
| Compliance & Risk Gates (`ENABLE_CUSTODIAL_A2U_PAYOUTS="false"`, `ENABLE_HIGH_VALUE_PAYMENTS="false"`, >=100 Pi WebAuthn Step-Up) | Worker+D1 & Express+SQLite | **PASS** | `wrangler.toml` & `system_settings` enforce non-custodial mode and cap/block high-value payouts; orders `>= 100 Pi` require fresh 15-minute `webauthn_verified_at` (`403 WEBAUTHN_STEP_UP_REQUIRED`) |
| Live Testnet Isolation (`testnet_live` rejects `pi_sandbox_*` payloads) | Worker+D1 (`tests/integration/worker-d1.test.ts`) | **PASS** | Returns `400 SANDBOX_PAYLOAD_REJECTED_IN_LIVE_MODE` when `PI_NETWORK_MODE=testnet_live` receives sandbox IDs |
| WooCommerce Plugin Compatibility & HMAC Signed Order Flow (`v1.0.1`) | Worker+D1 (`tests/integration/worker-d1.test.ts`) + PHP Inspection | **PASS** | `integrations/woocommerce/pi-trade-connect.php` declares `custom_order_tables` (HPOS) and `cart_checkout_blocks`; Worker+D1 verifies `Bearer ptc_test_*` API key order creation, encrypted webhook secret (`v1.` AES-256-GCM), HMAC-SHA256 webhook signature parity, and R2 plugin ZIP serving |
| Stale `PENDING` Payment Expiration (Cron Maintenance) | Worker+D1 (`runScheduledMaintenance`) | **PASS** | Cron expires stale `PENDING` payments older than `expires_at` (`expiredPayments: 1`) |
| Live Pi Developer Portal Testnet Payment (`https://api.minepi.com/v2`) | Remote Cloudflare Worker & Mobile Pi Browser | **BLOCKED** | `PI_API_KEY` and `PI_APP_ID` are unset in Cloudflare Worker secrets / `wrangler.toml`; requires Pi Developer Portal Testnet app configuration and Pi Browser mobile Test-Pi wallet |
| Mainnet Live Payment Execution | Mainnet (`PI_NETWORK_MODE=mainnet`) | **NOT TESTED** | Strictly prohibited under current Testnet-only mandate; must remain disabled until full Testnet verification, separate Mainnet infrastructure, and Pi Mainnet approval |

---

## 2. Architecture & Integrity Guarantees Verified in Code

1. **Dual-Runtime Parity**: Both the Cloudflare Worker (`apps/worker/src/routes/payments.ts`) and Express reference backend (`apps/api/src/routes/payments.ts`) use shared domain rules in `packages/payment-core/` (`decimal-money.ts`, `commission-engine.ts`, `state-machine.ts`) and `packages/security/src/risk-engine.ts`.
2. **Payment Verification Strictness (`validateLivePiPaymentDto`)**: Whenever `piNetworkMode !== 'testnet_sandbox'`, `/approve`, `/complete`, and `/reconcile` verify exact `identifier`, amount tolerance (`<= 0.0000001` Pi), matching blockchain `txid`, and strict Pi network label (`"Pi Testnet"` for Testnet, `"Pi Network"` for Mainnet).
3. **Database Uniqueness & Inventory Guards**: `transactions` enforces unique `(payment_id, tx_type)` (`idx_transactions_payment_type_unique`), `payments` enforces unique `pi_payment_id` and `pi_txid`, and `inventory` enforces `CHECK (quantity_available >= 0)` backed by atomic conditional batch updates in D1 and `better-sqlite3` transactions in Express.

---

## 3. Recommended Next Step for Live Test-Pi Verification

1. Set `PI_APP_ID` in `wrangler.toml` (`[vars]`) for your **Testnet** portal app and push `PI_API_KEY` via `npx wrangler secret put PI_API_KEY` (only if flipping `PI_NETWORK_MODE` to `testnet_live`; leave `testnet_sandbox` if using the sandbox walkthrough).
2. Run a complete Test-Pi purchase from mobile Pi Browser on `https://testnet.pi-trade-connect.site` and verify blockchain txid recording, receipt PDF generation, and WooCommerce webhook delivery (`POST /wc-api/pi_trade_connect`).
