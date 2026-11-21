# API Reference (v1)

Base path: `/api/v1`

## Authentication
- **Session Cookie + CSRF**: Browser sessions use `ptc_session` HttpOnly cookie + `X-CSRF-Token` header on `POST`/`PATCH`/`DELETE`.
- **Merchant API Key**: Server-to-server requests (WooCommerce, PHP/JS SDKs) use `Authorization: Bearer ptc_test_...` or `ptc_live_...`.

## Endpoints
- `GET /api/v1/health` — Operational health, active Pi network mode, and compliance flags.
- `GET /api/v1/plans` — Subscription tiers and fee schedules.
- `POST /api/v1/auth/register` — Register buyer, merchant, or initial admin bootstrap.
- `POST /api/v1/auth/login` — Authenticate with lockout & optional TOTP MFA.
- `POST /api/v1/auth/verify-email` — Confirm email verification token.
- `POST /api/v1/auth/pi-verify` — Verify Pi SDK access token against `GET /v2/me`.
- `POST /api/v1/auth/mfa/setup` & `POST /api/v1/auth/mfa/enable` — Provision TOTP 2FA QR URI and verify authenticator code (mandatory for Merchant accounts).
- `POST /api/v1/auth/webauthn/*` — Register WebAuthn passkeys and perform TouchID/FaceID biometric step-up verification (>= 100 Pi).
- `POST /api/v1/auth/session/keepalive` & `POST /api/v1/auth/logout` — Reset idle-session timer or terminate session cleanly.
- `GET /api/v1/merchants/dashboard` — Merchant analytics, stores, keys, webhooks, orders, disputes, recurring plans, and Quick Send.
- `GET /api/v1/merchants/audit-logs` — Merchant-scoped immutable hash-chained audit logs.
- `POST /api/v1/merchants/stores` — Register WooCommerce/Shopify/OpenCart/custom store.
- `POST /api/v1/merchants/api-keys` — Issue hashed API key (MAINNET keys require TOTP MFA enabled).
- `POST /api/v1/merchants/webhooks` & `POST /api/v1/merchants/webhooks/:id/test` — Register SSRF-filtered webhook endpoint with encrypted per-endpoint `whsec_*` HMAC signing secret.
- `POST /api/v1/merchants/disputes/:disputeId/respond` — Submit merchant dispute response and notify buyer.
- `POST /api/v1/merchants/recurring-plans` & `POST /api/v1/merchants/recurring-subscriptions` — Manage recurring billing plans and cycle invoices.
- `POST /api/v1/merchants/quick-send` — Issue Quick Send payment requests / A2U-gated requests (with WebAuthn step-up for >= 100 Pi).
- `GET /api/v1/commerce/listings` — Active verified merchant products and services.
- `POST /api/v1/commerce/purchase-requests` — Post buyer RFQ and run matching engine.
- `POST /api/v1/commerce/seller-offers` — Submit seller quote referencing owned merchant listing.
- `POST /api/v1/commerce/orders` & `GET /api/v1/commerce/orders/:id` — Create server-verified order with fee calculation and inspect order summary.
- `POST /api/v1/payments/create` — Bind `piPaymentId` with idempotency, risk evaluation, and API key merchant scoping.
- `POST /api/v1/payments/approve` — Execute Pi Platform `/approve` with bounded transient retry.
- `POST /api/v1/payments/complete` — Execute Pi Platform `/complete`, validate DTO amount/txid/network, and settle commission ledger.
- `POST /api/v1/payments/:piPaymentId/reconcile` — Reconcile stalled `PENDING`/`APPROVED` payments against official Pi `GET /v2/payments/{id}`.
- `POST /api/v1/payments/cancel` — Cancel `PENDING`/`APPROVED` payment with Pi API sync and audit logging.
- `GET /api/v1/payments/history/me`, `PUT /api/v1/payments/:paymentId/note`, `POST /api/v1/payments/favorites/toggle` — Authenticated buyer transaction history, private notes, and favorite wallets.
- `POST /api/v1/payments/refunds` — Submit owner-verified refund request.
- `POST /api/v1/payments/disputes` — Open evidence-backed buyer dispute and trigger merchant notification/webhook.
- `POST /api/v1/payments/reviews` — Submit verified buyer-owned purchase review.
- `GET /api/v1/admin/overview`, `GET /api/v1/admin/audit-logs`, `PATCH /api/v1/admin/settings` — Admin KPIs, KYB queue, chain integrity check, and strictly validated settings.
