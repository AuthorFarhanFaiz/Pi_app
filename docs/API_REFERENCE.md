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
- `GET /api/v1/merchants/dashboard` — Merchant analytics, stores, keys, webhooks, orders.
- `POST /api/v1/merchants/stores` — Register WooCommerce/Shopify/OpenCart/custom store.
- `POST /api/v1/merchants/api-keys` — Issue hashed API key.
- `POST /api/v1/merchants/webhooks` — Register webhook endpoint.
- `GET /api/v1/commerce/listings` — Active verified merchant products and services.
- `POST /api/v1/commerce/purchase-requests` — Post buyer RFQ and run matching engine.
- `POST /api/v1/commerce/orders` — Create server-verified order with fee calculation.
- `POST /api/v1/payments/create` — Bind `piPaymentId` with idempotency & risk evaluation.
- `POST /api/v1/payments/approve` — Execute Pi Platform `/approve`.
- `POST /api/v1/payments/complete` — Execute Pi Platform `/complete` and settle ledger.
- `POST /api/v1/payments/refunds` — Submit refund request.
- `POST /api/v1/payments/disputes` — Open evidence-backed buyer dispute.
- `GET /api/v1/admin/overview` — Admin KPIs, KYB queue, risk events, audit logs.
