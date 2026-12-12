# TRADE CONNECT PI — Known Limitations & Safety Boundaries

1. **Testnet-First Default Configuration**
   - Production `wrangler.toml` keeps `PI_NETWORK_MODE = "testnet_live"`, `PI_APP_ID = "trade-connect-pi-bcay"`, `ENABLE_CUSTODIAL_A2U_PAYOUTS = "false"`, and `ENABLE_HIGH_VALUE_PAYMENTS = "false"`. Real Mainnet commerce and automated App-to-User payouts remain blocked until Pi Network Business KYB verification and owner sign-off are explicitly configured.

2. **Live Pi Portal Testing Requires Server Secret**
   - Live `testnet_live` and `mainnet` verification requires pushing `PI_API_KEY` via `npx wrangler secret put PI_API_KEY` and setting `PI_APP_ID` in `wrangler.toml [vars]`. When `PI_API_KEY` is unset, live Testnet/Mainnet verification fails safely (`PI_SERVER_API_KEY_MISSING`).

3. **Optional Cloudflare KV & R2 Bindings**
   - `KV_STORE` (distributed rate limiting/caching) and `STORAGE_BUCKET` (R2 object storage for ZIP downloads) are optional in `wrangler.toml`. When unbound on Free Tier, rate limiting falls back cleanly to per-isolate memory, and `/downloads/*.zip` returns HTTP `404` (`R2_STORAGE_NOT_CONFIGURED`) until an R2 bucket is bound and populated with `npm run package:zips` + `wrangler r2 object put`.

4. **Pi Browser Context for Real Wallet Popups**
   - Live `Pi.authenticate()` and `Pi.createPayment()` SDK calls execute inside the Pi Browser environment (`window.Pi`) with `sandbox: true` on Testnet. Deterministic sandbox payment helpers (`pi_sandbox_*`) are disabled and rejected whenever `PI_NETWORK_MODE = "testnet_live"`.

5. **Cloudflare Remote Operations Require Authenticated Environment**
   - Applying D1 migrations (`--remote`) and deploying updated static assets/Workers (`npx wrangler deploy`) must be executed in an environment authenticated with Cloudflare (`npx wrangler whoami`). Never target Mainnet infrastructure or domain settings during Testnet deployment.

6. **WebAuthn Passkeys in Embedded WebViews / Pi Browser**
   - Some versions of Android WebView and embedded Pi Browser do not expose `PublicKeyCredential` or hardware platform authenticators (`NotSupportedError` / `InvalidWebAuthnResponse`). TRADE CONNECT PI detects browser capability cleanly via `detectWebAuthnCapabilities()`, translates errors via `formatWebAuthnBrowserError()`, and preserves Email + Password, 2FA TOTP/Recovery Codes, and Pi Sign-In as full first-class alternatives.

7. **Transactional Email Delivery Provider Not Bundled by Default**
   - `POST /api/v1/auth/forgot-password` generates single-use SHA-256 hashed 30-minute tokens in `password_reset_tokens` cleanly and exposes `resetTokenPreview` only outside production (`!cfg.isProduction`). Connecting an external transactional SMTP/API mailer (e.g., Resend/Postmark) is required before enabling self-service email delivery in unattended production.
