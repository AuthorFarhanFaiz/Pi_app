# Security Summary

**Runtimes Hardened**: Cloudflare Workers + D1 (`apps/worker/`) & Express + SQLite (`apps/api/`)
**Testnet Safety Defaults Preserved**: `PI_NETWORK_MODE=testnet_sandbox`, `ENABLE_HIGH_VALUE_PAYMENTS=false`, `ENABLE_CUSTODIAL_A2U_PAYOUTS=false`

### Issues Resolved
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| Open Super Admin Registration (`ADMIN_BOOTSTRAP`) | `apps/worker/src/routes/auth.ts` | 31 | Public registration accepted `ADMIN_BOOTSTRAP` and allowed creating a `SUPER_ADMIN` before any admin existed; the frontend also exposed a hidden admin-setup trigger. | Critical | Fixed | Removed `ADMIN_BOOTSTRAP` from Zod `registerSchema` (Worker & Express) and removed the setup option from `src/pages/AccountAndAuthPage.tsx`. Added `idx_single_super_admin` in migration `0009`. |
| Unverified & Unlocked Super Admin Governance | `apps/worker/src/routes/admin.ts` | 29 | Super Admin checks accepted any `SUPER_ADMIN` row without enforcing the sole authorized email, email verification, active TOTP 2FA, or per-action step-up verification. | Critical | Fixed | Added `requireSuperAdminGovernance` locking governance strictly to `author.farhanfaiz@gmail.com` with verified email, active MFA, and TOTP/password/WebAuthn step-up verification on `PATCH /settings`, `GET /users`, and `PATCH /users/:id/role`. |
| Guest Order & Payment Endpoint Authorization | `apps/worker/src/routes/payments.ts` | 88 | Unauthenticated callers knowing an order UUID or `piPaymentId` could initiate `/create`, `/approve`, `/complete`, `/cancel`, read `GET /orders/:id`, or replay idempotency responses. | Critical | Fixed | Issued short-lived HMAC-SHA256 `guestCheckoutToken` values on guest orders, added `X-Guest-Checkout-Token` / session / API-key ownership enforcement in `authorizeOrderAccess` (before idempotency lookup), and wired `CheckoutPage` to send the token header. |
| Atomic Inventory & Completion Race Conditions | `apps/worker/src/routes/payments.ts` | 695 | Stock decrement used `MAX(0, ...)` without checking conditional atomic changes, allowing concurrent checkouts to oversell or create duplicate `SALE` transactions. | High | Fixed | Removed `MAX(0, ...)` clamping so D1/SQLite `CHECK (quantity_available >= 0)` triggers rollback on oversell, pre-checked inventory before calling Pi `/complete`, added atomic `WHERE status = 'APPROVED'` update check, and added `idx_transactions_payment_type_unique` + `ACTIVE_PAYMENT_EXISTS` / `ORDER_NOT_PAYABLE` guards. |
| Suspended Merchant Storefront & Order Leaks | `apps/worker/src/routes/commerce.ts` | 210 | Suspended or rejected merchants remained visible in public listing search and matching results and could still accept new `POST /orders` calls. | High | Fixed | Filtered out `SUSPENDED` and `REJECTED` merchants from public listings and RFQ auto-matching, and blocked new orders against suspended/rejected merchants with `403 MERCHANT_UNAVAILABLE`. |
| Unsafe URL Schemes (`javascript:` / `data:`) | `apps/worker/src/crypto.ts` | 611 | Listing images, store URLs, website URLs, and dispute evidence links were rendered or stored without checking URL protocols. | Medium | Fixed | Added `isSafeHttpUrl` and `isSafeEvidenceRefOrUrl` across Worker and Express registration, merchant profiles, catalog listings, and dispute submissions, plus `sanitizeImageUrl` in `src/pages/CommercePages.tsx`. |
| Express `system_settings` SQL Parameter Order Bug | `apps/api/src/routes/admin.ts` | 635 | Express `PATCH /api/v1/admin/settings` bound `(value, key)` into `INSERT INTO system_settings (key, value, ...)` backwards. | Medium | Fixed | Corrected parameter order to `(key, value)` to match column order and D1 behavior. |
| Migration Order & AI Key/Prompt Hardening | `packages/payment-core/src/migrate.ts` | 14 | Lexicographic filename sorting risked mis-ordering migrations (`10_*.sql` before `2_*.sql`), and AI redaction omitted `ptc_test_`, `whsec_`, and `otpauth://` strings. | Medium | Fixed | Switched migration sorting to numeric prefix parsing (`parseInt(a, 10) - parseInt(b, 10)`), expanded `redactPossibleSecrets` in `packages/ai-core/src/service.ts`, and bounded chat message & history sizes. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| Per-Endpoint Webhook HMAC Signing | `apps/worker/src/webhook-dispatcher.ts` | Outbound webhooks decrypt each endpoint's `whsec_*` secret stored with AES-256-GCM (`CREDENTIAL_ENCRYPTION_KEY`) and sign `${timestamp}.${body}`. |
| Password Storage & MFA | `apps/worker/src/crypto.ts` | Supports PBKDF2-SHA256 and scrypt verification, account lockout after failed attempts, mandatory merchant TOTP MFA, and WebAuthn biometric passkeys. |
| Database Schema Integrity | `database/d1/migrations/0009_security_rbac_integrity.sql` | Enforces `idx_single_super_admin`, `idx_transactions_payment_type_unique`, `CHECK (quantity_available >= 0)` on `inventory`, and append-only SHA-256 hash-chained `audit_logs` triggers. |
| Financial Arithmetic Precision | `packages/payment-core/src/decimal-money.ts` | Stores monetary totals as integer stroops (`1 Pi = 10,000,000 stroops`) via `decimal.js` without floating-point rounding errors. |

## PoC Verification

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
