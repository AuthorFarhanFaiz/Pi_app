# MANUAL TESTING CHECKLIST — TRADE CONNECT PI

**Purpose**: End-to-End Interactive Verification Script for Operator Execution After Deploying Remote Testnet Changes (`pi-app` / `https://testnet.pi-trade-connect.site`)  
**Prerequisite**: Remote D1 migrations `0001..0011` applied, Cloudflare Worker secrets provisioned (`SESSION_SECRET`, `COOKIE_SECRET`, `WEBHOOK_SIGNING_SECRET`, `CREDENTIAL_ENCRYPTION_KEY`, `PI_OAUTH_CLIENT_ID`, `PI_API_KEY`), and latest build deployed.

---

## 1. Pre-Flight API Sanity Checks

- [ ] Visit `https://testnet.pi-trade-connect.site/api/v1/health` -> confirm HTTP `200`, `"status": "healthy"`, `"configReady": true`, and `"databaseSchemaReady": true`.
- [ ] Visit `https://testnet.pi-trade-connect.site/api/v1/config/public` -> confirm:
  - `"piOauthReady": true`
  - `"piOauthConfigured": true`
  - `"securitySecretsReady": true`
  - `"piNetworkMode": "testnet_sandbox"` (or `"testnet_live"`)
  - `"webauthnRpId": "testnet.pi-trade-connect.site"`

---

## 2. Standard Browser Authentication (Desktop Chrome / Safari / Edge)

- [ ] **No Fake Pi Browser Misclassification**:
  1. Open `https://testnet.pi-trade-connect.site/signin` in Desktop Chrome (DevTools Network + Console open).
  2. Confirm **no** `Pi.authenticate` call fires automatically or unexpectedly.
  3. Confirm the Pi Sign-In button routes via `POST /api/v1/auth/pi-oauth/start` cleanly.
- [ ] **Pi OAuth Sign-In (`accounts.pinet.com`)**:
  1. Click **Continue with Pi Network** in Chrome.
  2. Verify browser redirects to `https://accounts.pinet.com/oauth/authorize?...&scope=username%20wallet_address` (without `payments` scope).
  3. Approve identity access on Pi Portal -> confirm redirect back to `/signin/callback` -> signed-in Buyer session created cleanly (`pi_uid` & `@piUsername` shown on Account page, no 500 error).
  4. Click **Deny/Cancel** on Pi Portal -> confirm `/signin/callback` displays a clean recoverable cancellation message without crashing.
- [ ] **Email + Password Registration, Login & Password Reset**:
  1. Register a fresh Buyer account on `/register` with matching password & confirm password.
  2. Confirm login + sign out + forgot password (`/forgot-password`) -> reset password -> old session invalidated, new password logs in cleanly.
- [ ] **WebAuthn Passkey Registration & Sign-In**:
  1. On a signed-in account (`/account`), click **Register Passkey**.
  2. Complete browser biometric / security key prompt -> confirm passkey appears in enrolled passkeys list.
  3. Sign out -> click **Sign In with Passkey** on `/signin` -> confirm passwordless sign-in succeeds without `503`/`500` errors.
  4. If 2FA is enabled on the account, verify Passkey Sign-In seamlessly transitions into the 6-digit TOTP MFA verification step.
- [ ] **TOTP 2FA & Single-Use Recovery Codes**:
  1. Enable TOTP 2FA on `/account` by scanning the SVG QR code -> verify 6-digit code -> download/save single-use recovery codes.
  2. Sign out and log back in using one recovery code -> confirm the used code cannot be reused a second time.
- [ ] **Pi Link / Unlink Account Safety**:
  1. On a password-less Pi-only Buyer account, attempt to unlink Pi identity -> verify API blocks with `CANNOT_UNLINK_LAST_AUTH_METHOD`.
  2. Register a passkey (or set password), then unlink Pi identity -> confirm unlink succeeds and passkey login still works.

---

## 3. Mobile Pi Browser WebView Authentication & Checkout

- [ ] **Pi Browser Sign-In (`Pi.authenticate`)**:
  1. Open `https://testnet.pi-trade-connect.site/signin` inside the **Pi Browser** mobile app.
  2. Confirm **"Continue with Pi Network"** invokes `Pi.authenticate(['username', 'wallet_address'], onIncompletePaymentFound)` cleanly (no infinite spinner).
  3. Confirm `/api/v1/auth/pi-sdk-login` issues a valid session and lands on `/marketplace` or `/account`.
- [ ] **Test-Pi 3-Phase Payment Lifecycle**:
  1. Add a Testnet product (< 100 Pi) to checkout from `/marketplace`.
  2. Confirm Pi Browser Wallet indicator shows connected state (while Desktop Chrome shows `Standard Browser` prompt rather than falsely showing `Connected`).
  3. Initiate payment -> confirm server `create` -> server `approve` -> wallet prompt -> blockchain submission -> server `complete` -> receipt view & PDF invoice download.
- [ ] **High-Value (>= 100 Pi) Step-Up Protection**:
  1. Attempt an order >= 100 Pi on a verified Testnet configuration -> confirm server requires fresh WebAuthn biometric step-up (`WEBAUTHN_STEP_UP_REQUIRED`) or enforces non-custodial high-value limit cleanly when `ENABLE_HIGH_VALUE_PAYMENTS="false"`.

---

## 4. Merchant, WooCommerce & Admin Governance

- [ ] **Merchant Onboarding & MFA Gate**:
  1. Register a Merchant account -> verify Merchant KYB dashboard prompts for mandatory TOTP 2FA setup on sensitive actions.
  2. Create a product with SKU & positive stock -> verify listing appears on `/marketplace` once merchant is visible/verified.
  3. Generate a Testnet API Key (`ptc_test_*`) and Webhook endpoint -> verify secret shows once on creation.
- [ ] **WooCommerce HPOS Plugin Verification**:
  1. Install `PI-TRADE-CONNECT-WOOCOMMERCE-PLUGIN.zip` (v1.0.1) on a staging WordPress + WooCommerce 8.x/9.x site with HPOS enabled.
  2. Configure Testnet endpoint `https://testnet.pi-trade-connect.site` + Merchant API key + Webhook secret.
  3. Place a test checkout order and confirm order transitions cleanly via signed webhook delivery.
- [ ] **Super Admin Governance (`author.farhanfaiz@gmail.com`)**:
  1. Log in as sole `SUPER_ADMIN` with verified email & TOTP MFA enabled -> visit `/admin`.
  2. Verify immutable audit log chain validation displays intact (`valid: true`).
  3. Promote a buyer account to `ADMIN` (confirm step-up password or TOTP is required), verify audit entry recorded, then demote back cleanly.
