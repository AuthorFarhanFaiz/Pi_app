# Troubleshooting

## 1. Pi SDK (`window.Pi`) Not Detected at Checkout
- Standard desktop browsers do not inject `window.Pi` outside the Pi Browser unless using the Testnet Sandbox Verification harness.
- In production/Mainnet, instruct buyers to open checkout inside the official Pi Browser.

## 2. `403 CSRF_VALIDATION_FAILED`
- Cookie-authenticated `POST`/`PATCH`/`DELETE` requests require the `X-CSRF-Token` header returned by `/api/v1/auth/login` or `/api/v1/auth/me`.
- Server-to-server integrations using `Authorization: Bearer ptc_...` API keys bypass CSRF checks automatically.

## 3. `403 RISK_OR_COMPLIANCE_BLOCKED` on Large Orders
- Orders at or above `HIGH_VALUE_THRESHOLD_STROOPS` (default 1,000 Pi) are blocked while `ENABLE_HIGH_VALUE_PAYMENTS=false`. Complete KYB and legal review before raising thresholds.

## 4. WooCommerce Webhook Not Updating Order
- Verify the WooCommerce webhook URL `https://your-site.com/?wc-api=ptc_pi_webhook` is publicly reachable over HTTPS and that the `Webhook Signing Secret` matches.
