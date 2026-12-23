# Deployment & Production Architecture Guide (Cloudflare-Only)

**CRITICAL SAFETY RULE:** Keep `PI_NETWORK_MODE="testnet_sandbox"` or `"testnet_live"`, `ENABLE_CUSTODIAL_A2U_PAYOUTS="false"`, and `ENABLE_HIGH_VALUE_PAYMENTS="false"` until Pi Network Business KYB verification, Mainnet App listing approval, and explicit owner financial sign-off are completed. Never share the Testnet `pi-app` Worker or `pi-trade-connect-db` database with Mainnet.

---

## 1. Full-Stack Cloudflare Infrastructure Architecture

TRADE CONNECT PI deploys completely on Cloudflare edge infrastructure without external Node servers or external managed databases:

1. **Frontend (`dist/` + `public/validation-key.txt`)** — Served from **Cloudflare Workers Static Assets** (`[assets]` in `wrangler.toml`) with `run_worker_first = ["/api/*", "/downloads/*"]`.
2. **Backend API (`apps/worker/src/index.ts`)** — Runs on **Cloudflare Workers** using **TypeScript + Hono** with Web Crypto (`PBKDF2-SHA256`, `AES-256-GCM`, `HMAC-SHA256`, `TOTP`), `@simplewebauthn/server`, and `decimal.js`.
3. **Database (`DB` binding)** — **Cloudflare D1** relational SQL database (`database/d1/migrations/0001..0012_*.sql`) storing monetary values in exact integer stroops (`1 Pi = 10,000,000 stroops`) with immutable `audit_logs` triggers and an isolated Preview binding (`pi-app-preview-db`).
4. **Edge Cache & Rate Limiting (`KV_STORE` binding, optional)** — **Cloudflare KV** for distributed edge rate limiting and 60s catalog/metrics caching (with clean in-isolate fallback when unbound).
5. **Object Storage (`STORAGE_BUCKET` binding, optional)** — **Cloudflare R2** for `/downloads/PI-TRADE-CONNECT-COMPLETE.zip` and `/downloads/PI-TRADE-CONNECT-WOOCOMMERCE-PLUGIN.zip`.
6. **Scheduled Maintenance (`[triggers] crons`)** — **Cloudflare Cron Triggers** (`*/15 * * * *`) expire stale `PENDING` payments, purge expired sessions/WebAuthn challenges/password reset tokens, and retry failed outbound webhooks (verifying actual delivery results before marking `DELIVERED`).

*(Note: `server.ts` + `apps/api/` remain intact strictly for local Node preview / automated comparison tests on `http://localhost:3000`.)*

---

## 2. Step-by-Step Cloudflare Provisioning & Deployment (Testnet)

### Step 1: Authenticate & Provision Cloudflare D1
```bash
npx wrangler login
npx wrangler d1 create pi-trade-connect-db
npx wrangler d1 create pi-app-preview-db
```
Bind `pi-trade-connect-db` (`database_id`) and `pi-app-preview-db` (`preview_database_id` + `[[previews.d1_databases]]`) in `wrangler.toml`.

### Step 2: Back Up & Apply Versioned D1 Migrations (`0001..0012`)
**Mandatory before migrating a live database**: take a D1 backup first (see [Backup and Recovery](BACKUP_AND_RECOVERY.md)), then apply forward-only migrations:
```bash
# Always back up remote D1 before applying migrations
npx wrangler d1 export pi-trade-connect-db --remote \
  --output "./backups/d1-backup-$(date -u +%Y%m%d-%H%M%S).sql"

# Apply migrations to Testnet production or PR preview DB
npx wrangler d1 migrations apply pi-trade-connect-db --remote
# Or for PR #2 preview D1:
npx wrangler d1 migrations apply pi-trade-connect-db --preview --remote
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
Keep `PI_APP_ID = "trade-connect-pi-bcay"` and `PI_NETWORK_MODE = "testnet_live"` in `wrangler.toml [vars]`, keeping `ENABLE_HIGH_VALUE_PAYMENTS = "false"` and `ENABLE_CUSTODIAL_A2U_PAYOUTS = "false"`.

### Step 5: GitHub Actions PR Preview Workflow (`.github/workflows/pr2-testnet-preview.yml`)
When running Cloudflare Worker Previews in CI/CD:
- Required `CLOUDFLARE_API_TOKEN` repository secret scopes:
  - `Account` → `Workers Scripts: Edit`
  - `Account` → `D1: Edit`
  - `Account` → `Workers Previews: Edit` (or Worker Builds preview upload permission)
- Ensure `wrangler preview` secrets are initialized for the preview environment (or via Preview Secret sync) and run `wrangler preview --config wrangler.toml` so preview deployments bind strictly to `pi-app-preview-db` (`74baa04d-21a6-4db7-a585-1e2af1d3f341`).

### Step 6: Build & Deploy Testnet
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

## 3. Isolated Mainnet Provisioning Templates (Future KYB Launch Only)

Do **not** deploy Mainnet until Pi Business KYB, Pi Developer Portal Mainnet review, and legal entity disclosures are complete. When ready, provision a completely separate Worker and D1 database using the non-live templates:
- Worker config template: `infrastructure/cloudflare/wrangler.mainnet.example.toml` (`name = "pi-app-mainnet"`, `PI_NETWORK_MODE = "mainnet"`, separate `database_id`, `APP_URL = "https://pi-trade-connect.site"`)
- Secret provisioning checklist: `infrastructure/cloudflare/.env.mainnet.example`

---

## 4. Post-Deploy Verification Endpoints
- `GET https://testnet.pi-trade-connect.site/validation-key.txt` — Returns Pi Network domain verification key (`HTTP 200`).
- `GET https://testnet.pi-trade-connect.site/api/v1/health` — Returns D1 connectivity, active `piNetworkMode`, binding availability, and compliance gates (`HTTP 200`).
- `GET https://testnet.pi-trade-connect.site/api/v1/config/public` — Returns safe public Pi SDK bootstrap data.
- `GET https://testnet.pi-trade-connect.site/api/v1/admin/config-status` (Admin RBAC) — Returns secret-free readiness audit across Worker bindings, secrets, and variables.

---

## 5. Rollback Procedure
1. Roll back to the previous Worker deployment via `npx wrangler rollback` or Cloudflare Dashboard → Workers & Pages → Deployments.
2. If schema/data rollback is needed, restore D1 via Cloudflare D1 Time Travel (`npx wrangler d1 time-travel restore pi-trade-connect-db --timestamp=...`) or the pre-migration SQL snapshot.
3. Verify `/api/v1/health` reports `status: "healthy"`.
