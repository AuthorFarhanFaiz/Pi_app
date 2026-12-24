# Pi Network SDK v2 & Payment Integration — TRADE CONNECT PI

> See also [Pi Network Testnet Setup & Feasibility Notes](PI_NETWORK_INTEGRATION.md) for historical developer-portal onboarding checklists.

## 1. Official Pi SDK v2 Implementation (`src/lib/pi-sdk.ts`)
TRADE CONNECT PI loads the official Pi SDK (`https://sdk.minepi.com/pi-sdk.js`) and initializes strictly by server-reported mode:
- **`testnet_sandbox`**: `Pi.init({ version: "2.0", sandbox: true })` (deterministic sandbox harness allowed ONLY when `PI_API_KEY` is absent and mode is explicitly `testnet_sandbox`).
- **`testnet_live`** (active Testnet Worker default): `Pi.init({ version: "2.0", sandbox: true })`, requiring real `PI_API_KEY` and rejecting `pi_sandbox_*` tokens/payments with HTTP `400`.
- **`mainnet`**: `Pi.init({ version: "2.0", sandbox: false })`, blocked behind explicit admin configuration AND configured Mainnet `PI_API_KEY` + `PI_APP_ID`.

---

## 2. Authentication Flows
1. **Pi OAuth 2.0 Redirect (`accounts.pinet.com`)**:
   - Endpoint: `POST /api/v1/auth/pi-oauth/start` -> `GET /signin/callback` -> `POST /api/v1/auth/pi-oauth/callback`.
   - Scopes: `username wallet_address` (identity-only OAuth scopes; payment scope is never mixed into identity OAuth).
   - Security: Single-use HMAC-signed state verification, URL fragment scrubbing, server verification via `GET https://api.minepi.com/v2/me`.
2. **Pi Browser SDK Login (`POST /api/v1/auth/pi-sdk-login`)**:
   - Inside Pi Browser, `Pi.authenticate(['username', 'payments'], onIncompletePaymentFound)` yields an access token verified server-side against `GET /v2/me`.
   - Verifies UID match (`users.pi_uid`) and handles incomplete payments queued prior to session establishment.

---

## 3. Server-Verified 3-Phase U2A Payment Lifecycle
1. **`POST /api/v1/payments/create`**: Validates order ownership / guest token / merchant API key, verifies order payable state, enforces single-transaction & risk limits, enforces idempotency (`Idempotency-Key`), and binds `payer_pi_uid` (`users.pi_uid` if linked).
2. **`POST /api/v1/payments/approve`**: Fetches authoritative payment DTO from `GET /v2/payments/{id}`, checks `identifier`, `user_uid`, `metadata.orderId`, exact amount tolerance, and network (`Pi Testnet` vs `Pi Network`), calls `POST /v2/payments/{id}/approve`, and marks `APPROVED`.
3. **`POST /api/v1/payments/complete`**: Re-verifies stock availability (accounting for `inventory_reservations` holds from cart checkout!), re-validates live DTO (`status.developer_approved`, `transaction.txid`), calls `POST /v2/payments/{id}/complete`, atomically commits inventory holds, settles `transactions` / `commissions` / `seller_payouts`, transitions order `lifecycle_stage` to `PAID`, and emits `PAID` timeline + outbound merchant webhook events.
4. **`POST /api/v1/payments/:piPaymentId/reconcile`**: Crash-safe recovery querying Pi Platform API `/v2/payments/{id}` to finish stuck approvals/completions or release reservations cleanly if cancelled in Pi Wallet.

---

## 4. Settlement, Commissions & External Blockers
- **Transparent Ledger**: Every completed payment records `gross_stroops`, `fee_stroops`, `net_seller_stroops`, `sender_address`, `receiver_address`, and a row in `seller_payouts` (`UNPAID_LEDGER_ACCRUED` with `payout_method = 'A2U_DISABLED_PENDING_ELIGIBILITY'`).
- **Honest Non-Custodial Guardrail**: Because Pi Platform API v2 U2A payments credit the registered Application Wallet and do not provide native single-tx multi-party splits, automated App-to-User (A2U) payouts (`ENABLE_CUSTODIAL_A2U_PAYOUTS="false"`) and Mainnet live payments remain disabled until Pi Developer Portal Mainnet review and Pi Business KYB approval are granted. No fake Mainnet TXIDs or fake automated payouts are ever generated.
