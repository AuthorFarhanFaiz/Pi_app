# Security Summary

**Runtimes Hardened**: Cloudflare Workers + D1 (`apps/worker/`), Express + SQLite (`apps/api/`), Frontend (`src/`), WooCommerce Plugin (`integrations/woocommerce/`), and Partner SDKs (`integrations/sdk/`)
**Testnet Safety Defaults Preserved**: `wrangler.toml` runs `PI_NETWORK_MODE=testnet_live` with `piSdkSandboxMode=true`, `ENABLE_HIGH_VALUE_PAYMENTS=false`, and `ENABLE_CUSTODIAL_A2U_PAYOUTS=false`; Express/dev `.env.example` preserves `testnet_sandbox` until live Testnet credentials are configured.

### Issues Resolved (Including PR #2 + Final Testnet Hardening)
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| Live Pi Payment DTO & Payer Identity Validation | `apps/worker/src/routes/payments.ts`, `apps/api/src/routes/payments.ts` | 370, 705 | Live Testnet payment approval/completion/reconciliation needed strict validation of Pi `identifier`, `user_uid` (`payerPiUid`), `metadata.orderId`, exact amount tolerance, `txid`, and `network`; signed-in buyers also lacked a cross-account `users.pi_uid` binding check on `/payments/create`. | High | Fixed | Enforced `validateLivePiPaymentDto(...)` across `/approve`, `/complete`, and `/reconcile`, required `payerPiUid` on live `/create`, and enforced `403 PAYER_PI_UID_MISMATCH` whenever a signed-in buyer's linked `users.pi_uid` conflicts with `payerPiUid`. |
| WooCommerce Live Payment Compatibility (`v1.0.1`) | `integrations/woocommerce/assets/js/ptc-checkout.js`, `integrations/woocommerce/includes/class-ptc-gateway.php`, `integrations/woocommerce/includes/class-ptc-api-client.php` | 60, 294, 152 | Live Testnet validation (`metadata.orderId`, `payerPiUid`) and Promise-returning Pi SDK callbacks (`onReadyForServerApproval`, `onReadyForServerCompletion`, `onCancel`, `onIncompletePaymentFound`) were incomplete in the WooCommerce plugin. | High | Fixed | Updated `ptc-checkout.js` to capture `authResult.user.uid`, supply `metadata: { orderId, ptcOrderId, wcOrderId }`, return native Promises from SDK callbacks, pass `payerPiUid` to `ptc_approve_payment`, and invoke `ptc_cancel_payment` / `ptc_reconcile_payment`; added matching PHP handlers and client methods. |
| Pre-Session Incomplete Payment Recovery | `src/lib/pi-sdk.ts`, `src/pages/AccountAndAuthPage.tsx`, `src/pages/CommercePages.tsx` | 135, 432, 1147 | Calling `/payments/:id/reconcile` inside `Pi.authenticate`'s `onIncompletePaymentFound` before sign-in completed triggered unauthenticated `401` responses and dropped recovery. | Medium | Fixed | Added an in-memory incomplete-payment queue (`queuePendingIncompletePayment` / `flushPendingIncompletePayments`), deferred `AccountAndAuthPage` incomplete-payment recovery until after `/pi-sdk-login`, `/pi-verify`, or 2FA completes, and flushed queued items at checkout as well. |
| Standard Browser vs Pi Browser Auth Misrouting | `src/lib/pi-sdk.ts`, `src/pages/AccountAndAuthPage.tsx`, `src/pages/CommercePages.tsx` | 92, 432, 1147 | Loading `https://sdk.minepi.com/pi-sdk.js` in `index.html` defined `window.Pi` in Chrome and other standard browsers, causing `Boolean(getWindowPi())` to misroute standard browser logins into `Pi.authenticate()` instead of Official Pi OAuth. | High | Fixed | Added strict `isPiBrowserEnvironment()` detection (`PiBrowser` / `PiNet` / verified Pi host iframe referrer), plus `waitForWindowPi()` and `piOauthReady` routing so standard browsers reliably use `https://accounts.pinet.com/oauth/authorize` (`username wallet_address`). |
| Isolated Preview D1 & Preview CORS Scoping | `wrangler.toml`, `apps/worker/src/config.ts`, `apps/worker/src/index.ts`, `.github/workflows/pr2-testnet-preview.yml` | 15, 10, 104 | Preview workflow risked targeting production D1 or failing CORS checks on `*-pi-app.farhanfaiz-author.workers.dev` preview URLs. | Medium | Fixed | Bound `preview_database_id = "74baa04d-21a6-4db7-a585-1e2af1d3f341"` (`pi-app-preview-db`) in `wrangler.toml`, added `cfg.isPreview` so preview CORS allows only `*-pi-app.farhanfaiz-author.workers.dev` when `ENVIRONMENT=preview` (keeping production CORS exact-match), and scoped CI migrations to `--preview --remote`. |
| Privacy & Storage Disclosure Accuracy | `src/pages/HomeAndInfoPages.tsx` | 919, 1064, 1097 | Architecture and Privacy documentation listed `scrypt` / `SHA-256` session notes without explicitly listing PBKDF2-SHA256 / scrypt and browser telemetry-free UI/checkout storage keys (`ptc_theme`, `ptc_privacy_mode`, `ptc_active_checkout_order`, etc.). | Low | Fixed | Updated hashing disclosure to `salted PBKDF2-SHA256 / scrypt` and documented every first-party `localStorage` and `sessionStorage` key in Privacy Section 7. |
| Open Super Admin Registration & Governance Lock | `apps/worker/src/routes/auth.ts`, `apps/worker/src/routes/admin.ts` | 153, 29 | Public registration previously allowed `ADMIN_BOOTSTRAP` and Super Admin routes needed single-owner governance + step-up MFA checks. | Critical | Fixed | Removed `ADMIN_BOOTSTRAP`, added `idx_single_super_admin`, and locked governance to `author.farhanfaiz@gmail.com` with verified email, active MFA, and step-up verification. |
| Guest Order / Payment Authorization & Inventory Concurrency | `apps/worker/src/routes/payments.ts`, `database/d1/migrations/0009_security_rbac_integrity.sql` | 296, 761 | Order/payment endpoints needed strict `X-Guest-Checkout-Token` / ownership checks before idempotency replay and atomic oversell rollback. | Critical | Fixed | Enforced HMAC-SHA256 guest checkout tokens, `CHECK (quantity_available >= 0)` atomic rollback on concurrent `/complete`, and `idx_transactions_payment_type_unique`. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| Live Pi DTO & Payer Binding | `apps/worker/src/routes/payments.ts`, `apps/api/src/routes/payments.ts` | Verifies `identifier`, `user_uid === payerPiUid`, `metadata.orderId === order.id`, amount tolerance (`<= 0.0000001`), exact `network` label, `txid` match, and `403 PAYER_PI_UID_MISMATCH` against `users.pi_uid`. |
| Chrome vs Pi Browser Auth Isolation | `src/lib/pi-sdk.ts`, `src/pages/AccountAndAuthPage.tsx` | Standard desktop/mobile browsers initiate signed OAuth (`POST /api/v1/auth/pi-oauth/start`); native `Pi.authenticate` is gated on Pi Browser / PiNet detection. |
| Preview Isolation | `wrangler.toml`, `apps/worker/src/index.ts`, `.github/workflows/pr2-testnet-preview.yml` | All preview runs deploy against `pi-app-preview-db` (`74baa04d-...`) and never touch `pi-trade-connect-db` (`58608f7e-...`). |
| Database Schema & Monetary Precision | `database/d1/migrations/0001..0012`, `packages/payment-core/src/decimal-money.ts` | Stores money as integer stroops (`1 Pi = 10,000,000 stroops`), protects inventory via `CHECK (quantity_available >= 0)`, and chains `audit_logs` via SHA-256 triggers. |

## PoC Verification

### Linked Payer Pi UID Enforcement & WooCommerce Live Compatibility
#### Summary
| Field | Value |
|---|---|
| Issue Type | Payment Payer Identity Binding & External Gateway Contract |
| Impact | High |
| Affected Files | `apps/worker/src/routes/payments.ts:705`, `apps/api/src/routes/payments.ts:622`, `integrations/woocommerce/assets/js/ptc-checkout.js:60`, `integrations/woocommerce/includes/class-ptc-gateway.php:294` |
| Test Scenario | Sign in as a buyer with linked `users.pi_uid`, submit `POST /api/v1/payments/create` with a mismatched `payerPiUid` vs matching `payerPiUid` across Worker+D1 and Express; inspect WooCommerce checkout contract. |

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Signed-in buyer (`users.pi_uid = 'pi_bound_worker_1'`) sends `payerPiUid = 'pi_other_wallet_999'` to `POST /api/v1/payments/create` | Query checks `SELECT pi_uid FROM users WHERE id = ?` and returns `403 PAYER_PI_UID_MISMATCH` (**Handled Safely**) |
| 2 | Same buyer sends matching `payerPiUid = 'pi_bound_worker_1'` | Payment record is created with `201 Created` on both Worker+D1 and Express (**Verified**) |
| 3 | WooCommerce checkout executes `Pi.authenticate(['username', 'payments'], ...)` -> `Pi.createPayment(...)` | Captures `authResult.user.uid`, passes `metadata.orderId`, returns Promises in approval/completion callbacks, and supports `ptc_cancel_payment` / `ptc_reconcile_payment` (**Verified**) |

---

### Pre-Session Incomplete Payment Queue & Post-Login Recovery
#### Summary
| Field | Value |
|---|---|
| Issue Type | Unauthenticated Recovery Timing During `Pi.authenticate` |
| Impact | Medium |
| Affected Files | `src/lib/pi-sdk.ts:135`, `src/pages/AccountAndAuthPage.tsx:432`, `tests/unit/ux-helpers.test.ts:189` |
| Test Scenario | Trigger `buildIncompletePaymentHandler(..., { deferUntilAuthenticated: true })`, test flushing before login (`401`) and after login (`200`). |

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | `onIncompletePaymentFound` fires during Pi SDK authentication before session cookie exists | `queuePendingIncompletePayment` stores `{ identifier, txid }` in memory with zero network calls (**Handled Safely**) |
| 2 | Flush runs while unauthenticated (`401`) | Entry stays queued for retry (**Verified**) |
| 3 | Login succeeds and `flushPendingIncompletePayments` runs | Calls `POST /api/v1/payments/:id/reconcile` with `{ txid }` and drains the queue cleanly on `200 OK` (**Verified**) |

---

### Preview Origin CORS Scoping & Production Isolation
#### Summary
| Field | Value |
|---|---|
| Issue Type | Cloudflare Workers Preview Origin Handling |
| Impact | Medium |
| Affected Files | `apps/worker/src/config.ts:10`, `apps/worker/src/index.ts:104`, `tests/integration/worker-d1.test.ts:586` |
| Test Scenario | Send `Origin: https://pr2-pi-app.farhanfaiz-author.workers.dev` and untrusted origins against Worker with `ENVIRONMENT=preview` vs `ENVIRONMENT=production`. |

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | `ENVIRONMENT=preview` receives `Origin: https://pr2-pi-app.farhanfaiz-author.workers.dev` | `cfg.isPreview === true` reflects the valid Cloudflare preview origin while keeping `isProduction: true` strict secret gates (**Verified**) |
| 2 | `ENVIRONMENT=preview` receives `Origin: https://evil-phish.example.com`, or `ENVIRONMENT=production` receives the preview origin | `access-control-allow-origin` header is omitted (**Handled Safely**) |

---

### Concurrent Last-Item Checkout & Oversell Prevention
#### Summary
| Field | Value |
|---|---|
| Issue Type | Check-Then-Act Stock Race & Duplicate Settlement |
| Impact | High |
| Affected File | `apps/worker/src/routes/payments.ts:1165` |
| Test Scenario | Product has `quantity_available = 1`. Two orders are approved, then both send `POST /api/v1/payments/complete` concurrently via `Promise.all`. |

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Both concurrent requests execute `db.batch([...])` with `quantity_available = quantity_available - 1` | First request sets `quantity_available = 0` (`200 OK`) |
| 2 | Second concurrent request attempts `0 - 1` | Violates `CHECK (quantity_available >= 0)`, rolls back atomically, and returns `409 INSUFFICIENT_INVENTORY` (**Handled Safely**) |
| 3 | Duplicate `/complete` replay checks `idx_transactions_payment_type_unique` | Strictly `1` transaction row exists and `quantity_available` remains `0` (**Verified**) |
