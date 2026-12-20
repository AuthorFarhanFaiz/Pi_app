# PI PAYMENT TEST REPORT — TRADE CONNECT PI

**Scope**: Live & Sandbox 3-Phase Pi Payment Lifecycle (`create` -> `approve` -> `complete`), Payer UID Binding, Incomplete Payment Recovery (`onIncompletePaymentFound` Queue + `/reconcile`), Concurrent Inventory Oversell Prevention, Stroops Decimal Arithmetic, WooCommerce Integration, and Testnet vs. Mainnet Boundaries

---

## 1. Payment Test Summary Matrix

| Payment Scenario / Control | Environment Tested | Result | Verification Evidence |
|---|---|---|---|
| Stroops Integer Conversion (`10^-7` Pi) & Tiered Commission Math | Unit Suite (`packages/payment-core/src/decimal-money.ts`) | **PASS** | `tests/unit/payment-core.test.ts` (6 tests): exact stroops integer math, >7 decimal rejection, fee/net seller accrual calculations |
| Order Creation (`POST /api/v1/commerce/orders`) & Signed Guest Checkout Token | Worker+D1 & Express+SQLite | **PASS** | `tests/integration/worker-d1.test.ts`, `tests/security/testnet-completion-regression.test.ts`; guest tokens verified via constant-time HMAC |
| Live `testnet_live` DTO Validation (`identifier`, `user_uid`, `metadata.orderId`, `amount`, `network`, `txid`) | Worker+D1 & Express+SQLite (`validateLivePiPaymentDto`) | **PASS** | `tests/integration/payment-lifecycle.test.ts` & `tests/security/testnet-readiness-e2e.test.ts`: enforces exact `payerPiUid`, `metadata.orderId === order.id`, amount tolerance (`<= 0.0000001`), exact network string, transient `503` retry |
| Authenticated Buyer `users.pi_uid` Mismatch Guard (`403 PAYER_PI_UID_MISMATCH`) | Worker+D1 & Express+SQLite | **PASS** | `tests/security/testnet-completion-regression.test.ts` & `tests/integration/payment-lifecycle.test.ts`: linked buyer `pi_uid` mismatch blocked with `403`; matching `payerPiUid` returns `201` |
| Order Idempotency, Active Payment Conflict & Duplicate TXID Prevention | Worker+D1 & Express+SQLite | **PASS** | `tests/security/master-finalization-regression.test.ts` & `tests/security/testnet-completion-regression.test.ts`: prevents duplicate orders, rejects second concurrent payment (`409 ACTIVE_PAYMENT_EXISTS`), prevents duplicate `pi_txid` (`409 DUPLICATE_TXID_BLOCKED`) |
| Concurrent Inventory Deduction / Oversell Prevention | Worker+D1 & Express+SQLite (`Promise.all` on 1 unit) | **PASS** | Strictly `[200, 409]` across concurrent checkouts; `CHECK (quantity_available >= 0)` rolls back oversells; single `SALE` / `PAYMENT_CAPTURE` transaction created |
| Pre-Session `onIncompletePaymentFound` Queue & Post-Login `/reconcile` Recovery | Frontend Helper (`src/lib/pi-sdk.ts`) & Backend `/reconcile` | **PASS** | `tests/unit/ux-helpers.test.ts` verifies pre-login queue avoids `401` drops, retains queue on `401`, and flushes cleanly via `POST /api/v1/payments/:id/reconcile` on `200`; `payment-lifecycle.test.ts` & `testnet-readiness-e2e.test.ts` verify backend recovery |
| Refund Accounting & Payout Reversal + A2U Disabled State | Worker+D1 & Express+SQLite | **PASS** | `tests/security/master-finalization-regression.test.ts` & `tests/security/phase1-4-remediation.test.ts`: verified refund reverses accrued seller payout (`REVERSED`), leaves `ENABLE_CUSTODIAL_A2U_PAYOUTS="false"` |
| Compliance & High-Value Gates (`>= 100 Pi` WebAuthn Step-Up, High-Value Off) | Worker+D1 & Express+SQLite | **PASS** | Enforces non-custodial mode and `403 WEBAUTHN_STEP_UP_REQUIRED` for unverified high-value payments |
| Live Testnet Isolation (`testnet_live` rejects `pi_sandbox_*` IDs) | Worker+D1 (`tests/integration/worker-d1.test.ts`) | **PASS** | Rejects `pi_sandbox_*` IDs with `400 SANDBOX_PAYLOAD_REJECTED_IN_LIVE_MODE` when `PI_NETWORK_MODE=testnet_live` |
| WooCommerce Plugin Live Compatibility (`ptc-checkout.js`, `class-ptc-gateway.php`, `class-ptc-api-client.php`) | Contract & Lifecycle Tests + PHP/JS Review | **PASS** | Captures `authResult.user.uid` (`payerPiUid`), sets `metadata.orderId`, returns Promises on approval/completion, wires `ptc_cancel_payment` and `ptc_reconcile_payment`, and passes `payerPiUid` to `create_payment` |
| Real Interactive Mobile Pi Browser Test-Pi Transaction | `https://testnet.pi-trade-connect.site` | **BLOCKED (Sandbox Limitation)** | Headless sandbox has no mobile Pi Browser / Pi Wallet runtime; must be executed by owner after pushing/deploying latest branch |
| Mainnet Live Payment Execution | Mainnet (`PI_NETWORK_MODE=mainnet`) | **NOT TESTED** | Intentionally prohibited during Testnet phase |

---

## 2. Live Payment Validation Contract Summary

1. **Order Creation**: Clients (CheckoutPage, JS/PHP SDKs, WooCommerce plugin) create the platform order first (`POST /api/v1/commerce/orders`), receiving `order.id`.
2. **SDK Call (`Pi.createPayment`)**: Passes `metadata: { orderId: order.id, ... }` and authenticates with `['username', 'payments']` to capture `authResult.user.uid` (`payerPiUid`).
3. **Server Create (`POST /api/v1/payments/create`)**: Requires `payerPiUid` in live modes (`testnet_live` / `mainnet`) and rejects signed-in buyers whose linked `users.pi_uid` disagrees (`403 PAYER_PI_UID_MISMATCH`).
4. **Server Approval & Completion (`/approve`, `/complete`, `/reconcile`)**: Calls Pi Platform API `/v2/payments/...` server-side with `Authorization: Key <PI_API_KEY>`, validates DTO via `validateLivePiPaymentDto(...)`, deducts inventory atomically, and records commission + accrued seller payout rows without custodial A2U transfers.
