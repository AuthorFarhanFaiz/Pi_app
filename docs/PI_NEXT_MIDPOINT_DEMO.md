# TRADE CONNECT PI — Pi Next Hackathon Midpoint Demo Guide (Testnet Only)

**Target URL:** `https://testnet.pi-trade-connect.site`  
**Fallback URL:** `https://pi-app.farhanfaiz-author.workers.dev`  
**Environment Boundary:** `PI_NETWORK_MODE=testnet_sandbox` (`ENABLE_HIGH_VALUE_PAYMENTS=false`, `ENABLE_CUSTODIAL_A2U_PAYOUTS=false`)

---

## 1. Testnet Safety & Configuration Summary

- **Mainnet Isolation:** Zero Mainnet DNS, Worker, D1 database, or secret references are touched. High-value payments (> 1,000 Pi) and custodial A2U payouts remain disabled by default.
- **Official Pi Auth Flows:**
  - **Pi Browser Native SDK Sign-In:** Calls `Pi.authenticate(['username', 'wallet_address'])` -> verifies server-side via `POST /api/v1/auth/pi-sdk-login` (creating a real signed session, enforcing `BUYER` provisioning, blocking direct 1-tap login for Merchant/Admin roles, and honoring 2FA `MFA_REQUIRED` challenges).
  - **Standard Browser Pi OAuth 2.0:** Redirects to `https://accounts.pinet.com/oauth/authorize` with `scope=username wallet_address` and callback `/signin/callback`, enforcing signed OAuth CSRF state cookies. If a mobile Chrome -> Pi Browser handoff crosses cookie jars (`INVALID_OAUTH_STATE`), `/signin/callback` offers one-tap **"Complete Sign-In Directly in Pi Browser"**.
  - **Email, Password, TOTP 2FA & WebAuthn Passkeys:** Fail-closed AES-256-GCM encryption for MFA/webhook secrets (`CREDENTIAL_ENCRYPTION_KEY`), UTC-safe lockouts, single-use recovery codes, and cross-subdomain passkey/COOP (`same-origin-allow-popups`) hardening.

---

## 2. 3-Minute Live Midpoint Demo Walkthrough

1. **0:00–0:40 — Marketplace & Architecture Overview (`/`)**
   - Show the Light Paper / Dark Obsidian responsive header (5 streamlined navigation links), Testnet Sandbox environment notice, bundled hero & storefront visuals, and live platform metrics (`/api/v1/analytics/public`).
2. **0:40–1:30 — Multi-Modal Authentication (`/register`)**
   - Demonstrate Email + Password Sign-Up/Sign-In, 2FA TOTP & recovery code flow, WebAuthn Passkey browser capability detection & registration, and Pi Network Sign-In (`accounts.pinet.com` in Chrome or native `Pi.authenticate` inside Pi Browser).
3. **1:30–2:20 — Verified 3-Phase Pi Testnet Checkout & Receipt (`/listings` -> Order)**
   - Browse seeded/merchant listings -> create an order -> execute the 3-phase Testnet flow (`payments/create` -> `approve` -> `complete`) with server-side exact stroop commission calculation, non-negative inventory safety, and instant PDF receipt export.
4. **2:20–3:00 — Merchant Portal, WooCommerce Plugin & AI Assistant (`/merchant-dashboard`, `/woocommerce`, `/ai`)**
   - Show Merchant Store API Key generation (`X-Merchant-Id` / signed HMAC webhooks), downloadable WooCommerce gateway ZIP, and verified platform documentation + AI Commerce Assistant.

---

## 3. Pre-Demo Remote Deployment Checklist (Run with Cloudflare Credentials)

Before presenting the live Testnet URL to judges or testers:

```bash
# 1. Apply all D1 migrations (0001..0011) to remote Testnet database
npx wrangler d1 migrations apply pi-trade-connect-db --remote

# 2. Ensure independent 64-hex production Worker secrets are set
npx wrangler secret put SESSION_SECRET
npx wrangler secret put COOKIE_SECRET
npx wrangler secret put WEBHOOK_SIGNING_SECRET
npx wrangler secret put CREDENTIAL_ENCRYPTION_KEY

# 3. Configure Pi Developer Portal Testnet credentials
npx wrangler secret put PI_OAUTH_CLIENT_ID
npx wrangler secret put PI_API_KEY
# (Also set PI_APP_ID in wrangler.toml [vars] when registered in Pi Developer Portal)

# 4. Build and deploy Testnet Worker + static assets
npm run build
npx wrangler deploy
```

### Verification Matrix
- **Automated (Verified Locally in Repo):** ESLint, Vitest unit/integration/security/E2E suites, secret scan (`npm run security:scan`), env audit (`npm run env:check`), Vite + Worker bundle build (`npm run build`), bundled image emission (`dist/assets/*.jpg`), and Wrangler dry-run (`npx wrangler deploy --dry-run`).
- **Live Remote & Hardware Device (Execute After Remote Deploy):**
  1. `GET https://testnet.pi-trade-connect.site/api/v1/health` -> `HTTP 200` (`status: "healthy"`).
  2. Test Email + Password sign-in and `/api/v1/auth/me` -> `HTTP 200`.
  3. Test Passkey registration & sign-in on HTTPS Chrome/Safari.
  4. Test Pi Browser native Sign-In & Testnet Sandbox Checkout end-to-end.
  5. Test standard Chrome Pi OAuth redirect (`accounts.pinet.com` -> `/signin/callback`).
