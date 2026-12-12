# Deployment & Production Architecture Guide (Cloudflare-Only)

**CRITICAL SAFETY RULE:** Keep `PI_NETWORK_MODE="testnet_sandbox"` or `"testnet_live"`, `ENABLE_CUSTODIAL_A2U_PAYOUTS="false"`, and `ENABLE_HIGH_VALUE_PAYMENTS="false"` until Pi Network Business KYB verification, Mainnet App listing approval, and explicit owner financial sign-off are completed.

---

## 1. Full-Stack Cloudflare Infrastructure Architecture

PI TRADE CONNECT deploys completely on Cloudflare edge infrastructure without external Node servers or external managed databases:

1. **Frontend (`dist/` + `public/validation-key.txt`)** — Served from **Cloudflare Workers Static Assets** (`[assets]` in `wrangler.toml`) with `run_worker_first = ["/api/*", "/downloads/*"]`.
2. **Backend API (`apps/worker/src/index.ts`)** — Runs on **Cloudflare Workers** using **TypeScript + Hono** with Web Crypto (`PBKDF2-SHA256`, `AES-256-GCM`, `HMAC-SHA256`, `TOTP`), `@simplewebauthn/server`, and `decimal.js`.
3. **Database (`DB` binding)** — **Cloudflare D1** relational SQL database (`database/d1/migrations/0001..0011_*.sql`) storing monetary values in exact integer stroops with immutable `audit_logs` triggers.
4. **Edge Cache & Rate Limiting (`KV_STORE` binding, optional)** — **Cloudflare KV** for distributed edge rate limiting and 60s catalog/metrics caching (with clean in-isolate fallback when unbound).
5. **Object Storage (`STORAGE_BUCKET` binding, optional)** — **Cloudflare R2** for `/downloads/PI-TRADE-CONNECT-COMPLETE.zip` and `/downloads/PI-TRADE-CONNECT-WOOCOMMERCE-PLUGIN.zip`.
6. **Scheduled Maintenance (`[triggers] crons`)** — **Cloudflare Cron Triggers** (`*/15 * * * *`) expire stale `PENDING` payments, purge expired sessions/WebAuthn challenges/password reset tokens, and retry failed outbound webhooks (verifying actual delivery results before marking `DELIVERED`).

*(Note: `server.ts` + `apps/api/` remain intact strictly for local Node preview / automated comparison tests on `http://localhost:3000`.)*

---

## 2. Step-by-Step Cloudflare Provisioning & Deployment

### Step 1: Authenticate & Provision Cloudflare D1
```bash
npx wrangler login
npx wrangler d1 create pi-trade-connect-db
```
Copy the returned `database_id` into `wrangler.toml` under `[[d1_databases]]`.

### Step 2: Apply Versioned D1 Migrations (`0001..0011`)
**Mandatory on existing and fresh Testnet deployments** so `users` has `mfa_pending_secret`, `mfa_last_used_step`, `mfa_recovery_codes_json`, `pi_linked_at`, `password_reset_tokens`, and non-negative inventory checks:
```bash
npx wrangler d1 migrations apply pi-trade-connect-db --remote
```
*(To migrate existing data from a local SQLite database non-destructively:)*
```bash
npm run sqlite:export-d1 -- ./data/pi-trade-connect.db ./data/d1-export.sql
npx wrangler d1 execute pi-trade-connect-db --remote --file=./data/d1-export.sql
```

### Step 3: Optional Free KV Namespace & R2 Deliverables Storage
```bash
# Optional KV namespace (Free tier included)
npx wrangler kv namespace create KV_STORE

# Optional R2 bucket (10 GB free tier; requires card on file in Cloudflare Billing)
npx wrangler r2 bucket create pi-trade-connect-storage
npm run package:zips
npx wrangler r2 object put pi-trade-connect-storage/PI-TRADE-CONNECT-COMPLETE.zip --file=PI-TRADE-CONNECT-COMPLETE.zip --remote
npx wrangler r2 object put pi-trade-connect-storage/PI-TRADE-CONNECT-WOOCOMMERCE-PLUGIN.zip --file=PI-TRADE-CONNECT-WOOCOMMERCE-PLUGIN.zip --remote
```
Uncomment the matching `[[kv_namespaces]]` and `[[r2_buckets]]` blocks in `wrangler.toml`.

### Step 4: Configure Independent Encrypted Worker Secrets
Production fails closed (`HTTP 503 SECURITY_CONFIGURATION_INCOMPLETE`) unless all four independent secrets are provisioned via Wrangler Secrets (never committed to `wrangler.toml` or git):
```bash
npx wrangler secret put SESSION_SECRET
npx wrangler secret put COOKIE_SECRET
npx wrangler secret put WEBHOOK_SIGNING_SECRET
npx wrangler secret put CREDENTIAL_ENCRYPTION_KEY
```
Configure Pi Network Testnet Portal credentials (`accounts.pinet.com` OAuth scopes `username wallet_address`, callback `<APP_URL>/signin/callback`, plus `POST /api/v1/auth/pi-sdk-login` inside Pi Browser):
```bash
npx wrangler secret put PI_API_KEY
npx wrangler secret put PI_OAUTH_CLIENT_ID
```
Set `PI_APP_ID = "trade-connect-pi-bcay"` and `PI_NETWORK_MODE = "testnet_live"` in `wrangler.toml [vars]`, keeping `ENABLE_HIGH_VALUE_PAYMENTS = "false"` and `ENABLE_CUSTODIAL_A2U_PAYOUTS = "false"`.

### Step 5: Build & Deploy
```bash
npm ci
npm run lint
npm test
npm run security:scan
npm run env:check
npm run build
npx wrangler deploy
```

---

## 3. Post-Deploy Verification Endpoints
- `GET https://testnet.pi-trade-connect.site/validation-key.txt` — Returns Pi Network domain verification key (`HTTP 200`).
- `GET https://testnet.pi-trade-connect.site/api/v1/health` — Returns D1 connectivity, active `piNetworkMode`, binding availability, and compliance gates (`HTTP 200`).
- `GET https://testnet.pi-trade-connect.site/api/v1/config/public` — Returns safe public Pi SDK bootstrap data.
- `GET https://testnet.pi-trade-connect.site/api/v1/admin/config-status` (Admin RBAC) — Returns secret-free readiness audit across Worker bindings, secrets, and variables.

---

## 4. Rollback Procedure
1. Roll back to the previous Worker deployment via `npx wrangler rollback` or Cloudflare Dashboard → Workers & Pages → Deployments.
2. If schema rollback is needed, restore D1 via Cloudflare D1 Time Travel (`npx wrangler d1 time-travel restore pi-trade-connect-db --timestamp=...`).
3. Verify `/api/v1/health` reports `status: "healthy"`.
