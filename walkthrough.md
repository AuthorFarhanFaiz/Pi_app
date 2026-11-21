# Security Summary

**Reviewed Files**: 64
**Issues Resolved**: 10

### Issues Resolved
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| Per-Endpoint Webhook HMAC Signing | `apps/api/src/services/webhook-dispatcher.ts` | 43 | Outbound webhooks were always signed with a single global fallback secret instead of the endpoint's issued `whsec_*` key, causing real WooCommerce stores using their issued secret to reject webhooks. | High | Fixed | Added migration `006` (`signing_secret_enc`), AES-256-GCM encryption in `POST /api/v1/merchants/webhooks`, and per-endpoint decryption in `dispatchMerchantWebhook`. |
| Missing Buyer Ownership Check on Reviews | `apps/api/src/routes/payments.ts` | 977 | Any signed-in user could post a verified review against another buyer's paid order ID. | Medium | Fixed | Added strict buyer ownership enforcement (`buyer_user_id` or `buyer_email`) and duplicate-review conflict protection (`409`). |
| Unscoped Seller Offer Listing Reference | `apps/api/src/routes/commerce.ts` | 261 | `POST /api/v1/commerce/seller-offers` did not verify the referenced purchase request existed or that the referenced product/service belonged to the submitting merchant. | Medium | Fixed | Verified purchase request existence, enforced listing ownership matching `req.auth.merchantId`, wrapped Pi amount conversion in validation handling, and prevented duplicate offers. |
| Cross-Merchant API Key Scope & Live Pi DTO Checks | `apps/api/src/routes/payments.ts` | 301 | Payment routes did not block a valid API key from one merchant operating on another merchant's order/payment, and `/complete` did not re-check live Pi DTO identifier/amount/txid/network fields. | High | Fixed | Added merchant API key scope checks across all payment routes, added buyer session ownership validation, and enforced live Pi DTO `identifier`, `amount`, `txid`, and `network` verification on `/approve`, `/complete`, and `/reconcile`. |
| Suspended/Rejected Merchant Risk Bypass | `packages/security/src/risk-engine.ts` | 60 | Merchants marked `SUSPENDED` or `REJECTED` only received +25 risk points and remained allowed to initiate payments. | High | Fixed | Blocked `SUSPENDED` and `REJECTED` merchants immediately (`RiskLevel.BLOCKED`, `allowed: false`). |
| Unvalidated System Setting Values | `apps/api/src/routes/admin.ts` | 277 | `PATCH /api/v1/admin/settings` accepted arbitrary string values for `pi_network_mode` and numeric thresholds without per-key range validation. | Medium | Fixed | Enforced strict per-key value allowlists (`true`/`false`, valid network mode enums, bounded integer ranges). |
| Public PII Exposure on Unauthenticated Lookups | `apps/api/src/routes/commerce.ts` | 466 | Unauthenticated `GET /orders/:id` and `GET /payments/:piPaymentId` returned `buyer_email` and `payer_pi_uid` fields in responses. | Medium | Fixed | Stripped `buyer_email`, `buyer_user_id`, and `payer_pi_uid` unless the requester is the order buyer, merchant owner, or admin. |
| WooCommerce Fallback Example URL & AJAX Order-Key Binding | `integrations/woocommerce/includes/class-ptc-gateway.php` | 31 | Defaulted API base URL to an `.example` domain and loaded WooCommerce orders in checkout AJAX handlers without verifying `order_key` or `needs_payment()`. | High | Fixed | Removed `.example` fallback URL, added HTTPS enforcement for `MAINNET` mode, added admin configuration notices, and enforced `hash_equals($order->get_order_key(), $order_key)`, `$order->needs_payment()`, and `ptc_order_id` binding. |
| WooCommerce Webhook Validation Hardening | `integrations/woocommerce/includes/class-ptc-webhook-handler.php` | 20 | Webhook handler did not verify strict numeric timestamp characters, `_ptc_order_id` metadata alignment, or order amount consistency. | Medium | Fixed | Enforced `ctype_digit` timestamp check, regex signature prefix normalization, `_ptc_order_id` match check, `amountPi` tolerance verification, and `payment.cancelled` handling. |
| Transitive Vulnerable Unused Package | `package.json` | 23 | Unused `archiver` dependency introduced a transitive `minimatch` vulnerability flagged by `npm audit`. | Low | Fixed | Removed unused `archiver` and `@types/archiver` dependencies (`package-zips.ts` uses Python `zipfile`) and updated lockfile. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| Password Storage & Lockout | `packages/security/src/crypto.ts` | Uses memory-hard `scrypt` (`N=16384, r=8, p=1`) with per-user 16-byte random salts, complexity validation, and 15-minute lockout after 5 failed attempts. |
| CSRF & Session Lifecycle | `apps/api/src/middleware/security.ts` | HttpOnly cookies paired with constant-time `X-CSRF-Token` validation, DB-enforced idle timeouts, and automatic session revocation on password change. |
| SQL Injection Prevention | `apps/api/src/routes/*.ts` | All SQLite queries use prepared parameterized statements (`better-sqlite3`). |
| Webhook SSRF & Replay Defense | `packages/security/src/crypto.ts` | Blocks private IPv4, loopback (in production), link-local, metadata hosts, and enforces a 300-second HMAC timestamp window. |
| Financial Arithmetic Precision | `packages/payment-core/src/decimal-money.ts` | Stores monetary totals as integer stroops (1 Pi = 10,000,000 stroops) using `decimal.js` for parsing/formatting without float rounding drift. |
| Audit Immutability & Biometric / MFA | `apps/api/src/routes/webauthn.ts` | SQLite triggers prevent `UPDATE`/`DELETE` on `audit_logs` with SHA-256 prev-hash chaining; TOTP MFA is mandatory for merchants and WebAuthn step-up is enforced for >= 100 Pi. |

## PoC Verification

### Per-Endpoint Webhook HMAC Signing Mismatch

#### Summary
| Field | Value |
|---|---|
| Issue Type | Signature Secret Mismatch |
| Impact | High |
| Affected File | `apps/api/src/services/webhook-dispatcher.ts:43` |
| Test Scenario | Register a webhook endpoint receiving `whsec_*`, trigger `webhook.test`, and verify the delivered `X-PTC-Signature` header equals HMAC-SHA256 using that `whsec_*` secret. |

#### How It Was Fixed
Per-endpoint `whsec_*` secrets are now encrypted with AES-256-GCM (`signing_secret_enc` via migration `006`) and decrypted per delivery inside `dispatchMerchantWebhook`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Merchant posts webhook URL to `POST /api/v1/merchants/webhooks` | `encryptSecret(secret)` stores ciphertext in `webhook_endpoints.signing_secret_enc` |
| 2 | Outbound webhook event invokes `dispatchMerchantWebhook` | Reads `signing_secret_enc` for that endpoint and decrypts with `decryptSecret` |
| 3 | Signs `${ts}.${rawBody}` with decrypted `whsec_*` secret | Receiver verifies `X-PTC-Signature` identically using its configured secret (**Handled Safely**) |

#### Conclusion
**Fix Verified** - Outbound webhooks now validate cryptographically against each WooCommerce/merchant endpoint's issued `whsec_*` secret.

---

### Buyer Review IDOR & Cross-Merchant Listing/API Key Scoping

#### Summary
| Field | Value |
|---|---|
| Issue Type | Missing Ownership & Scope Authorization |
| Impact | High |
| Affected File | `apps/api/src/routes/payments.ts:997` |
| Test Scenario | Attacker buyer attempts to submit a review on another buyer's paid order; Merchant B submits an offer with Merchant A's listing ID or calls `/payments/approve` with Merchant B's API key. |

#### How It Was Fixed
Added buyer ownership verification before accepting order reviews (`403 FORBIDDEN`), verified listing ownership in `POST /commerce/seller-offers`, and added `hasApiKeyMerchantMismatch` guards across all payment endpoints.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Attacker sends `POST /api/v1/payments/reviews` with victim's `orderId` | Server checks `order.buyer_user_id` and `order.buyer_email` against `req.auth` |
| 2 | Mismatch detected on `payments.ts:1000` | Returns `403 FORBIDDEN` without inserting review or altering merchant score |
| 3 | Merchant B sends `POST /api/v1/payments/approve` with API key B for Merchant A's payment | `hasApiKeyMerchantMismatch` rejects with `403 MERCHANT_SCOPE_MISMATCH` (**Handled Safely**) |

#### Conclusion
**Fix Verified** - Cross-account review spoofing, listing hijacking, and cross-merchant API key operations are all rejected before any state mutation.

---

### Suspended Merchant & Live Pi Payment Verification Bypass Prevention

#### Summary
| Field | Value |
|---|---|
| Issue Type | Missing Compliance State Gate & Response Field Validation |
| Impact | High |
| Affected File | `packages/security/src/risk-engine.ts:60` |
| Test Scenario | Admin suspends Merchant A and buyer tries creating a payment; separately, mock Pi `/complete` returns amount `1` Pi for a `10` Pi order. |

#### How It Was Fixed
Updated `evaluateTransactionRisk` to block `SUSPENDED` and `REJECTED` merchants immediately (`RiskLevel.BLOCKED`), and added `validateLivePiPaymentDto` checks on `/approve`, `/complete`, and `/reconcile`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Buyer requests `POST /api/v1/payments/create` for a suspended merchant | `evaluateTransactionRisk` matches `SUSPENDED` at `risk-engine.ts:60` and returns `403 RISK_OR_COMPLIANCE_BLOCKED` |
| 2 | Payment `/complete` receives a live Pi DTO with `amount: 1` for a `10` Pi DB payment | `validateLivePiPaymentDto` throws `Pi amount mismatch` at `payments.ts:80`, rolling back completion (**Handled Safely**) |

#### Conclusion
**Fix Verified** - Suspended merchants and amount/txid/network discrepancies in Pi API responses can never settle orders in the ledger.
