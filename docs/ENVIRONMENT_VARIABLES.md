# Environment Variables & Cloudflare Configuration Audit

PI TRADE CONNECT separates public configuration (`wrangler.toml [vars]`), infrastructure bindings (`DB`, `KV_STORE`, `STORAGE_BUCKET`, `WEBHOOK_QUEUE`, `ASSETS`), and encrypted Worker secrets (`npx wrangler secret put <NAME>`).

Inspect **Admin Dashboard → Production Environment & Live Pi Configuration Audit** (`GET /api/v1/admin/config-status`) for a secret-free live diagnostic report, or run `npm run env:check` locally.

---

## 1. Cloudflare Bindings & Environment Inventory

| Name | Scope | Production Requirement | Purpose & Source Audit |
|---|---|---|---|
| `DB` | `WORKER_BINDING` | **Required** | Cloudflare D1 relational SQL database (`pi-trade-connect-db`) storing integer stroops ledger, sessions, orders, and audit logs. |
| `ASSETS` | `WORKER_BINDING` | **Required** | Cloudflare Workers Static Assets serving `./dist` and `/validation-key.txt`. |
| `KV_STORE` | `WORKER_BINDING` | Optional (Free Tier) | Cloudflare KV namespace for distributed edge rate limiting & 60s catalog/metrics cache (in-isolate fallback when unbound). |
| `STORAGE_BUCKET` | `WORKER_BINDING` | Optional (R2) | Cloudflare R2 bucket serving deliverable ZIPs (`/downloads/*.zip`) and merchant attachments. |
| `WEBHOOK_QUEUE` | `WORKER_BINDING` | Optional (Workers Paid) | Cloudflare Queue for async webhook retries; falls back to `ctx.waitUntil` + Cron retries on Free Tier. |
| `APP_URL` | `WORKER_VAR` | **Required (HTTPS)** | Canonical public Workers origin (`https://testnet.pi-trade-connect.site`); auto-derives `ALLOWED_ORIGINS`, `WEBAUTHN_ORIGIN`, `WEBAUTHN_RP_ID`. |
| `ENVIRONMENT` | `WORKER_VAR` | **Required (`production`)** | Sets production cookie flags (`Secure; HttpOnly; SameSite=Lax`), strict CORS, and error message scrubbing. |
| `SESSION_SECRET` | **Worker Secret** | **Required (64-hex unique)** | HMAC-SHA256 key binding session-scoped CSRF tokens (`csrfToken = <nonce>.<sig>`). |
| `COOKIE_SECRET` | **Worker Secret** | **Required (64-hex unique)** | Cookie signing secret (must be independent from `SESSION_SECRET`, `WEBHOOK_SIGNING_SECRET`, `CREDENTIAL_ENCRYPTION_KEY`). |
| `WEBHOOK_SIGNING_SECRET` | **Worker Secret** | **Required (64-hex unique)** | Fallback HMAC-SHA256 signing secret for outbound merchant webhooks. |
| `CREDENTIAL_ENCRYPTION_KEY` | **Worker Secret** | **Required (64-hex unique, fail-closed)** | AES-256-GCM master encryption key for stored TOTP 2FA secrets (`mfa_secret`, `mfa_pending_secret`) and merchant webhook secrets (`v1.<iv>.<tag>.<ct>`). Production fails closed (`CREDENTIAL_ENCRYPTION_KEY_REQUIRED`) when unset or placeholder. |
| `CREDENTIAL_ENCRYPTION_LEGACY_KEYS` | **Worker Secret** | Optional | Comma-separated prior encryption keys accepted during decryption for zero-downtime key rotation. |
| `WEBAUTHN_RP_ID` | `WORKER_VAR` | **Required** | Relying Party domain (`testnet.pi-trade-connect.site`; never `localhost` in production). |
| `WEBAUTHN_ORIGIN` | `WORKER_VAR` | **Required (HTTPS)** | Exact browser origin verified during WebAuthn passkey registration & step-up assertions. |
| `PI_NETWORK_MODE` | `WORKER_VAR` | **Required** | Active network mode: `testnet_live` (active live Pi Testnet configuration in `wrangler.toml`), `testnet_sandbox` (local/CI sandbox harness only), or `mainnet` (never enable Mainnet flags on Testnet). |
| `PI_API_BASE_URL` | `WORKER_VAR` | Optional | Official Pi Platform API v2 endpoint (`https://api.minepi.com/v2`). |
| `PI_API_KEY` | **Worker Secret** | **Required for live Pi API verification** | Pi Developer Portal Server API Key (`Authorization: Key ...`). Verified server-side by `/pi-oauth/callback`, `/pi-sdk-login`, `/pi-verify`, and payment approval/completion. **Never expose to browser or `wrangler.toml [vars]`.** |
| `PI_APP_ID` | `WORKER_VAR` | **Required for Pi Portal integration** | Registered Pi Developer Portal App ID/Slug safely exposed to frontend via `GET /api/v1/config/public`. |
| `PI_OAUTH_CLIENT_ID` | **Worker Secret / Var** | **Required for Chrome/browser Pi OAuth 2.0** | Registered Pi Developer Portal OAuth Client ID used on `/api/v1/auth/pi-oauth/start` (`https://accounts.pinet.com/oauth/authorize`, callback URI: `<APP_URL>/signin/callback`, scopes: `username wallet_address`). Inside Pi Browser, `POST /api/v1/auth/pi-sdk-login` authenticates via `Pi.authenticate(['username', 'wallet_address'])`. |
| `ENABLE_CUSTODIAL_A2U_PAYOUTS` | `WORKER_VAR` | Optional (keep `false`) | Compliance gate blocking automated custodial App-to-User payouts until Pi Business KYB approval. |
| `ENABLE_HIGH_VALUE_PAYMENTS` | `WORKER_VAR` | Optional (keep `false`) | Financial risk gate blocking payments above `HIGH_VALUE_THRESHOLD_STROOPS` until liquidity & compliance sign-off. |
| `HIGH_VALUE_THRESHOLD_STROOPS` | `WORKER_VAR` | Optional | Default `10000000000` (1,000 Pi). |
| `SINGLE_TX_MAX_STROOPS` | `WORKER_VAR` | Optional | Hard per-transaction limit (`50000000000` = 5,000 Pi). |
| `REQUIRE_MANUAL_REVIEW_ABOVE_STROOPS` | `WORKER_VAR` | Optional | Manual risk review threshold (`5000000000` = 500 Pi). |
| `ALLOWED_ORIGINS` | `WORKER_VAR` | **Required (no `*`)** | Comma-separated browser CORS origins (`https://testnet.pi-trade-connect.site,https://pi-app.farhanfaiz-author.workers.dev`). |
| `VITE_API_BASE_URL` | Build / `WORKER_VAR` | Optional | Empty (`""`) for same-origin Cloudflare Workers + Assets full-stack deployments. |

---

## 2. Sandbox vs. Real Testnet vs. Mainnet Separation

| Mode (`PI_NETWORK_MODE`) | Backend `PI_API_KEY` | Frontend `Pi.init({ sandbox })` | Deterministic Sandbox Harness | Required Conditions |
|---|---|---|---|---|
| `testnet_sandbox` | Not required (empty) | `sandbox: true` | **Active** (when `PI_API_KEY` is unset) | Local dev / automated CI sandbox verification only |
| `testnet_live` | **Mandatory** (`Authorization: Key ...`) | `sandbox: true` (Official Pi Testnet) | **Disabled & Rejected** (`pi_sandbox_*` IDs and tokens return HTTP `400`) | Real Pi Developer Portal App + `PI_API_KEY` + `PI_APP_ID` + `/validation-key.txt` |
| `mainnet` | **Mandatory** (`Authorization: Key ...`) | `sandbox: false` | **Disabled & Rejected** | Completed Pi Business KYB, Pi Portal Mainnet listing approval, and owner sign-off |

---

## 3. Generating Independent Production Secrets

```bash
node -e "for (const k of ['SESSION_SECRET','COOKIE_SECRET','WEBHOOK_SIGNING_SECRET','CREDENTIAL_ENCRYPTION_KEY']) console.log(k + '=' + require('crypto').randomBytes(32).toString('hex'))"
```

Push each generated value directly to Cloudflare Workers Secrets:
```bash
npx wrangler secret put SESSION_SECRET
npx wrangler secret put COOKIE_SECRET
npx wrangler secret put WEBHOOK_SIGNING_SECRET
npx wrangler secret put CREDENTIAL_ENCRYPTION_KEY
```

For local `wrangler dev` testing only, place test values in git-ignored `.dev.vars` (never commit `.dev.vars` or `.env`).
