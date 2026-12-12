# Security Summary

**Runtimes Hardened**: Cloudflare Workers + D1 (`apps/worker/`) & Express + SQLite (`apps/api/`) + Frontend (`src/`)
**Testnet Safety Defaults Preserved**: `PI_NETWORK_MODE=testnet_sandbox`, `ENABLE_HIGH_VALUE_PAYMENTS=false`, `ENABLE_CUSTODIAL_A2U_PAYOUTS=false`

### Issues Resolved
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| Standard Browser vs Pi Browser Auth Misrouting | `src/lib/pi-sdk.ts`, `src/pages/AccountAndAuthPage.tsx`, `src/pages/CommercePages.tsx` | 81, 386, 1074 | Loading `https://sdk.minepi.com/pi-sdk.js` in `index.html` defined `window.Pi` in Chrome and other standard browsers, causing `Boolean(getWindowPi())` to misroute standard browser logins into `Pi.authenticate()` instead of Official Pi OAuth and mislabel WebAuthn browser capabilities. | High | Fixed | Added `isPiBrowserEnvironment()` checking the `PiBrowser` user-agent strictly, added `waitForWindowPi()` + `buildIncompletePaymentHandler()` for async Pi SDK loading inside Pi Browser, and exposed `piOauthReady` so Chrome routes reliably to `https://accounts.pinet.com/oauth/authorize` with `username wallet_address` scopes. |
| WebAuthn Options/Step-Up Secret & Migration Guards + Pi CSP | `apps/worker/src/routes/webauthn.ts`, `apps/worker/src/index.ts`, `apps/api/src/app.ts` | 324, 427, 871, 71 | `/webauthn/register/verify`, `/login/options`, and `/step-up/*` caught D1 schema errors as generic `400` responses instead of `503 DATABASE_MIGRATION_REQUIRED` and lacked consistent production secret checks; CSP omitted explicit Pi iframe/connect origins (`sandbox.minepi.com`, `accounts.pinet.com`, `wallet.pinet.com`). | Medium | Fixed | Added production secret guards (`503 SECURITY_CONFIGURATION_INCOMPLETE`) and rethrew missing-schema errors so the global handler returns `503 DATABASE_MIGRATION_REQUIRED`. Added explicit official Pi `connectSrc`/`frameSrc` CSP entries while retaining strict `frameAncestors: ['self']`. |
| Open Super Admin Registration (`ADMIN_BOOTSTRAP`) | `apps/worker/src/routes/auth.ts` | 153 | Public registration accepted `ADMIN_BOOTSTRAP` and allowed creating a `SUPER_ADMIN` before any admin existed; the frontend also exposed a hidden admin-setup trigger. | Critical | Fixed | Removed `ADMIN_BOOTSTRAP` from registration validation (Worker & Express) and removed the setup option from `src/pages/AccountAndAuthPage.tsx`. Added `idx_single_super_admin` in migration `0009`. |
| Unverified & Unlocked Super Admin Governance | `apps/worker/src/routes/admin.ts` | 29 | Super Admin checks accepted any `SUPER_ADMIN` row without enforcing the sole authorized email, email verification, active TOTP 2FA, or per-action step-up verification. | Critical | Fixed | Added `requireSuperAdminGovernance` locking governance strictly to `author.farhanfaiz@gmail.com` with verified email, active MFA, and TOTP/password/WebAuthn step-up verification on `PATCH /settings`, `GET /users`, and `PATCH /users/:id/role`. |
| Guest Order & Payment Endpoint Authorization | `apps/worker/src/routes/payments.ts` | 88 | Unauthenticated callers knowing an order UUID or `piPaymentId` could initiate `/create`, `/approve`, `/complete`, `/cancel`, read `GET /orders/:id`, or replay idempotency responses. | Critical | Fixed | Issued short-lived HMAC-SHA256 `guestCheckoutToken` values on guest orders, added `X-Guest-Checkout-Token` / session / API-key ownership enforcement in `authorizeOrderAccess` (before idempotency lookup), and wired `CheckoutPage` to send the token header. |
| Atomic Inventory & Completion Race Conditions | `apps/worker/src/routes/payments.ts` | 695 | Stock decrement used `MAX(0, ...)` without checking conditional atomic changes, allowing concurrent checkouts to oversell or create duplicate `SALE` transactions. | High | Fixed | Removed `MAX(0, ...)` clamping so D1/SQLite `CHECK (quantity_available >= 0)` triggers rollback on oversell, pre-checked inventory before calling Pi `/complete`, added atomic `WHERE status = 'APPROVED'` update check, and added `idx_transactions_payment_type_unique` + `ACTIVE_PAYMENT_EXISTS` / `ORDER_NOT_PAYABLE` guards. |
| Suspended Merchant Storefront & Order Leaks | `apps/worker/src/routes/commerce.ts` | 210 | Suspended or rejected merchants remained visible in public listing search and matching results and could still accept new `POST /orders` calls. | High | Fixed | Filtered out `SUSPENDED` and `REJECTED` merchants from public listings and RFQ auto-matching, and blocked new orders against suspended/rejected merchants with `403 MERCHANT_UNAVAILABLE`. |
| Unsafe URL Schemes (`javascript:` / `data:`) | `apps/worker/src/crypto.ts` | 738 | Listing images, store URLs, website URLs, and dispute evidence links were rendered or stored without checking URL protocols. | Medium | Fixed | Added `isSafeHttpUrl` and `isSafeEvidenceRefOrUrl` across Worker and Express registration, merchant profiles, catalog listings, and dispute submissions, plus `sanitizeImageUrl` in `src/pages/CommercePages.tsx`. |
| Express `system_settings` SQL Parameter Order Bug | `apps/api/src/routes/admin.ts` | 635 | Express `PATCH /api/v1/admin/settings` bound `(value, key)` into `INSERT INTO system_settings (key, value, ...)` backwards. | Medium | Fixed | Corrected parameter order to `(key, value)` to match column order and D1 behavior. |
| Migration Order & AI Key/Prompt Hardening | `packages/payment-core/src/migrate.ts` | 14 | Lexicographic filename sorting risked mis-ordering migrations (`10_*.sql` before `2_*.sql`), and AI redaction omitted `ptc_test_`, `whsec_`, and `otpauth://` strings. | Medium | Fixed | Switched migration sorting to numeric prefix parsing (`parseInt(a, 10) - parseInt(b, 10)`), expanded `redactPossibleSecrets` in `packages/ai-core/src/service.ts`, and bounded chat message & history sizes. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| Chrome vs Pi Browser Auth Isolation | `src/lib/pi-sdk.ts`, `src/pages/AccountAndAuthPage.tsx` | Standard desktop/mobile browsers always initiate server-state CSRF-signed OAuth (`POST /api/v1/auth/pi-oauth/start` -> `https://accounts.pinet.com/oauth/authorize` with `username wallet_address` scopes); native `Pi.authenticate` is strictly gated on `PiBrowser` UA. |
| Per-Endpoint Webhook HMAC Signing | `apps/worker/src/webhook-dispatcher.ts` | Outbound webhooks decrypt each endpoint's `whsec_*` secret stored with AES-256-GCM (`CREDENTIAL_ENCRYPTION_KEY`) and sign `${timestamp}.${body}`. |
| Password Storage & MFA | `apps/worker/src/crypto.ts` | Supports PBKDF2-SHA256 (`100,000` iterations) and scrypt verification, account lockout after 5 failed attempts, mandatory merchant TOTP MFA, and WebAuthn biometric passkeys. |
| Database Schema Integrity | `database/d1/migrations/0009_security_rbac_integrity.sql` | Enforces `idx_single_super_admin`, `idx_transactions_payment_type_unique`, `CHECK (quantity_available >= 0)` and `CHECK (reserved_quantity >= 0)` on `inventory` (from `0001`), and append-only SHA-256 hash-chained `audit_logs` triggers. |
| Financial Arithmetic Precision | `packages/payment-core/src/decimal-money.ts` | Stores monetary totals as integer stroops (`1 Pi = 10,000,000 stroops`) via `decimal.js` without floating-point rounding errors. |

## PoC Verification

### Chrome vs Pi Browser Detection & Worker Production Readiness Guards
#### Summary
| Field | Value |
|---|---|
| Issue Type | Standard Browser Auth Routing & Worker Configuration/Schema Error Handling |
| Impact | High |
| Affected Files | `src/lib/pi-sdk.ts:81`, `src/pages/AccountAndAuthPage.tsx:388`, `apps/worker/src/routes/webauthn.ts:427` |
| Test Scenario | Simulate Chrome with `window.Pi` loaded vs `PiBrowser` UA in `tests/unit/ux-helpers.test.ts`, and query Worker `/api/v1/auth/webauthn/login/options` + `/api/v1/config/public` in production mode without secrets in `tests/security/auth-recovery-and-passkey-regression.test.ts`. |

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Chrome loads `https://sdk.minepi.com/pi-sdk.js`, defining `window.Pi`, and calls `isPiBrowserEnvironment()` and `detectWebAuthnCapabilities()` | Returns `isPiBrowser: false` and keeps Chrome on the Official Pi OAuth redirect flow (**Handled Safely**) |
| 2 | Production Worker receives `POST /api/v1/auth/webauthn/login/options` with placeholder/missing secrets | Guard at `webauthn.ts:427` returns structured `503 SECURITY_CONFIGURATION_INCOMPLETE` instead of failing later with an opaque 500 (**Verified**) |
| 3 | Worker `GET /api/v1/config/public` runs with `ENVIRONMENT=production` and empty `PI_OAUTH_CLIENT_ID` | Returns `piOauthConfigured: false`, `piOauthReady: false`, and CSP allowing `https://accounts.pinet.com` and `https://sandbox.minepi.com` (**Verified**) |

---

### Unauthenticated Order & Payment Takeover Prevention
#### Summary
| Field | Value |
|---|---|
| Issue Type | Missing Caller Authorization on Order & Payment Lifecycle |
| Impact | Critical |
| Affected File | `apps/worker/src/routes/payments.ts:88` |
| Test Scenario | Call `GET /api/v1/commerce/orders/:id` and `POST /api/v1/payments/create` (including with an existing `Idempotency-Key`) without a buyer session or `X-Guest-Checkout-Token`. |

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Caller invokes `POST /api/v1/payments/create` for another user's order | `authorizeOrderAccess` runs before idempotency lookup at `payments.ts:271` |
| 2 | No valid buyer session, merchant API key, admin role, or matching HMAC `X-Guest-Checkout-Token` | Returns `401 AUTHENTICATION_OR_CHECKOUT_TOKEN_REQUIRED` (**Handled Safely**) |
| 3 | Buyer presents the order's `guestCheckoutToken` header | `verifyGuestCheckoutTokenAsync` verifies constant-time HMAC tied to `order.id` and allows payment creation (**Verified**) |

---

### Concurrent Last-Item Checkout & Oversell Prevention
#### Summary
| Field | Value |
|---|---|
| Issue Type | Check-Then-Act Stock Race & Duplicate Settlement |
| Impact | High |
| Affected File | `apps/worker/src/routes/payments.ts:695` |
| Test Scenario | Product has `quantity_available = 1`. Two orders are approved, then both send `POST /api/v1/payments/complete` concurrently via `Promise.all`. |

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Both concurrent requests call `db.batch([...])` containing atomic `WHERE status = 'APPROVED'` and `quantity_available = quantity_available - 1` | SQLite/D1 serializes batch execution; first request transitions `quantity_available` to `0` (`200 OK`) |
| 2 | Second concurrent request attempts `0 - 1` on `quantity_available` | Violates `CHECK (quantity_available >= 0)` constraint, rolls back batch cleanly, and returns `409 INSUFFICIENT_INVENTORY` (**Handled Safely**) |
| 3 | Follow-up replay on same payment checks `idx_transactions_payment_type_unique` | Strictly `1` transaction row created; `quantity_available` remains `0` (**Verified**) |

---

### Sole Super Admin Governance Lock & Step-Up Enforcement
#### Summary
| Field | Value |
|---|---|
| Issue Type | Privileged Role Governance & Step-Up Access Control |
| Impact | Critical |
| Affected File | `apps/worker/src/routes/admin.ts:29` |
| Test Scenario | Non-owner `SUPER_ADMIN` row, unverified email, missing MFA, or missing step-up credential attempts `GET /api/v1/admin/users` or `PATCH /api/v1/admin/users/:id/role`; owner promotes `BUYER` -> `ADMIN` with valid TOTP/password. |

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Request reaches `requireSuperAdminGovernance` at `admin.ts:29` | Rejects non-owner email (`403 SUPER_ADMIN_LOCKED`), unverified email (`403 EMAIL_VERIFICATION_REQUIRED`), or inactive MFA (`403 MFA_SETUP_REQUIRED`) |
| 2 | Mutating role/settings call omits `mfaCode` / `reauthPassword` / WebAuthn passkey | Rejects with `403 STEP_UP_VERIFICATION_REQUIRED` (**Handled Safely**) |
| 3 | Owner `author.farhanfaiz@gmail.com` supplies valid TOTP or password | Role updates cleanly, target user sessions are deleted from `sessions`, and immutable `audit_logs` + `admin_actions` rows are recorded (**Verified**) |
