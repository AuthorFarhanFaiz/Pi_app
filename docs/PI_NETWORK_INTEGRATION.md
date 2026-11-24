# Pi Network Integration, Testnet Setup & Feasibility Assessment

## 1. Verified Official Pi Platform API v2 Capabilities
- **Frontend SDK (`https://sdk.minepi.com/pi-sdk.js`)**:
  - `Pi.init({ version: "2.0", sandbox })` (`sandbox: true` for **both** `testnet_sandbox` and real `testnet_live`; `sandbox: false` ONLY for `mainnet`)
  - `Pi.authenticate(['username', 'payments'], onIncompletePaymentFound)` (payment authorization flow during checkout)
  - `Pi.createPayment({ amount, memo, metadata }, { onReadyForServerApproval, onReadyForServerCompletion, onCancel, onError })`
- **Pi OAuth 2.0 Sign-In (Identity Only)**:
  - Authorization endpoint: `https://accounts.pinet.com/oauth/authorize`
  - Scopes: `username wallet_address` (never mixes the payment scope into identity OAuth)
  - Callback URI: `<APP_URL>/signin/callback` with single-use HMAC-signed state verification on both success and error callbacks
- **Backend Platform API (`https://api.minepi.com/v2`)** — Server-only via `Authorization: Key <PI_API_KEY>`:
  - `GET /v2/me` (`Authorization: Bearer <accessToken>`) — Verifies Pi user access token and UID/username/wallet address
  - `POST /v2/payments/{payment_id}/approve`
  - `POST /v2/payments/{payment_id}/complete` (body `{ txid }`)
  - `GET /v2/payments/{payment_id}` (authoritative lookup & `/reconcile`)
  - `POST /v2/payments/{payment_id}/cancel`

---

## 2. Step-by-Step Real Pi Testnet Onboarding (`testnet_live`)

1. **Create App in Pi Developer Portal** (inside Pi Browser → `develop.pi`):
   - Set Hosting URL to your HTTPS application origin (`APP_URL`, e.g., `https://testnet.pi-trade-connect.site`).
   - Set OAuth Redirect URI to `https://testnet.pi-trade-connect.site/signin/callback`.
   - Copy the domain validation string into `/public/validation-key.txt` so `https://<your-domain>/validation-key.txt` returns the exact verification token with HTTP 200.
   - Generate and copy your **Server API Key**, note your **App ID / App Slug**, and configure `PI_OAUTH_CLIENT_ID`.
2. **Configure Backend Environment Variables (Server Only)**:
   ```env
   PI_NETWORK_MODE="testnet_live"
   PI_API_BASE_URL="https://api.minepi.com/v2"
   PI_API_KEY="<paste-real-pi-developer-portal-server-key>"
   PI_APP_ID="<paste-your-pi-app-id>"
   PI_OAUTH_CLIENT_ID="<paste-your-pi-oauth-client-id>"
   ```
   > Security check: Confirm `PI_API_KEY` is never prefixed with `VITE_` and never present in `dist/`.
3. **Verify Live Readiness & Connectivity**:
   - Run `npm run env:check` and confirm `Overall Ready` + `Pi App ID Set: true` + `Pi API Key Set: true`.
   - Sign in as Admin and open **Admin → Production Environment & Live Pi Configuration Audit** → click **Probe Pi API Host**.
4. **Execute End-to-End Real Pi Browser OAuth & Payment**:
   - Click **Continue with Pi** (`POST /api/v1/auth/pi-oauth/start`) -> Pi redirects to `/signin/callback` -> `POST /api/v1/auth/pi-oauth/callback` verifies state & token via `GET https://api.minepi.com/v2/me` and issues an HttpOnly session cookie.
   - Open WooCommerce or platform Checkout -> `Pi.createPayment(...)` calls `/api/v1/payments/create`, `/approve`, and `/complete` with strict amount/network checks and crash-safe recovery (`POST /api/v1/payments/:id/reconcile`).

---

## 3. Environment Separation Guardrails
- **`testnet_sandbox`**: Uses deterministic sandbox harness ONLY when `PI_NETWORK_MODE="testnet_sandbox"` and `PI_API_KEY` is unset.
- **`testnet_live`**: Rejects `pi_sandbox_*` payment IDs and `pi_sandbox_token_*` tokens with HTTP `400`, requires `PI_API_KEY`, and hides the browser Sandbox Simulator button from Checkout.
- **`mainnet`**: Requires explicit admin switch AND both `PI_API_KEY` and `PI_APP_ID` configured on the server; sets `Pi.init({ sandbox: false })`.

---

## 4. WooCommerce Credential Lifecycle (`integrations/woocommerce/`)
Merchants configure three per-store credentials in **WooCommerce → Settings → Payments → PI TRADE CONNECT**:
1. **Merchant API Key (`ptc_test_...` / `ptc_live_...`)**: Created in Merchant Dashboard (`POST /api/v1/merchants/api-keys`, stored SHA-256 hashed on server, shown once). Used by WooCommerce `POST /api/v1/commerce/orders` (`Authorization: Bearer ...`) to create locked `EXTERNAL_CART` orders.
2. **Store ID (`store_...`)**: Registered per external WooCommerce store (`POST /api/v1/merchants/stores`) and attached to external orders for auditability and store attribution.
3. **Webhook Signing Secret (`whsec_...`)**: Per-endpoint secret encrypted at rest with AES-256-GCM (`CREDENTIAL_ENCRYPTION_KEY`) using `WEBHOOK_SIGNING_SECRET` only as HMAC fallback. WooCommerce validates `X-PTC-Timestamp` (replay window) + `X-PTC-Signature` (`sha256=...`) with constant-time `hash_equals` before transitioning the order to `PAID`.

---

## 5. Critical Feasibility Findings (7-Point Assessment)
1. **Customer payment destination**: Standard User-to-App (`Pi.createPayment`) pays the **Application Wallet** linked to the Pi App in the Pi Developer Portal, not arbitrary third-party merchant personal wallets directly.
2. **Direct merchant receipt**: Achievable when each merchant connects their own Pi Developer Portal App (`Direct Merchant-Owned App Mode`).
3. **Application wallet payouts (A2U)**: Supported via Pi App-to-User (`POST /v2/payments` with `uid` + app wallet signing + `/complete`), subject to Pi Developer Portal approval and Mainnet wallet activation.
4. **Automatic split payments**: **NOT supported natively** by official Pi Platform API v2 in a single U2A transaction.
5. **Commission collection**: Platform service fees cannot be auto-split natively on-chain by Pi Platform v2. Compliant collection uses (a) Direct Merchant-Owned App Mode + SaaS subscription/service-fee invoicing, or (b) KYB-approved payment facilitator model.
6. **Refunds**: Supported via merchant direct refund or A2U payout when funded and KYB-authorized; never promised as automated custody without compliance approval.
7. **Required approvals**: Pi Developer Portal App registration, Mainnet App listing approval, and **Pi Network Business KYB** are mandatory before Mainnet commercial operation.
