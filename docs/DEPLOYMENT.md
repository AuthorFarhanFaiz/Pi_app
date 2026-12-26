# Deployment & Production Architecture Guide (Cloudflare-Only)

**CRITICAL SAFETY RULE:** Keep `PI_NETWORK_MODE="testnet_live"` (or `"testnet_sandbox"` for local offline dev), `ENABLE_CUSTODIAL_A2U_PAYOUTS="false"`, and `ENABLE_HIGH_VALUE_PAYMENTS="false"` until Pi Network Business KYB verification, Mainnet App listing approval, and explicit founder financial sign-off are completed. Never share the Testnet `pi-app` Worker or `pi-trade-connect-db` database with Mainnet.

---

## 1. Full-Stack Cloudflare Infrastructure Architecture

TRADE CONNECT PI deploys end-to-end on Cloudflare edge infrastructure without external Node servers or external managed databases:

1. **Frontend (`dist/` + `public/validation-key.txt`)** — Served from **Cloudflare Workers Static Assets** (`[assets]` in `wrangler.toml`) with `run_worker_first = ["/api/*", "/downloads/*"]`.
2. **Backend API (`apps/worker/src/index.ts`)** — Runs on **Cloudflare Workers** (`pi-app`) using **TypeScript + Hono** with Web Crypto (`PBKDF2-SHA256`, `AES-256-GCM`, `HMAC-SHA256`, `TOTP`), `@simplewebauthn/server`, and `decimal.js`.
3. **Database (`DB` binding)** — **Cloudflare D1** relational SQL database (`database/d1/migrations/0001..0015_*.sql`) storing monetary values in exact integer stroops (`1 Pi = 10,000,000 stroops`) with immutable `audit_logs` triggers and an isolated Preview binding (`pi-app-preview-db`).
4. **Edge Cache & Rate Limiting (`KV_STORE` binding, optional)** — **Cloudflare KV** for distributed edge rate limiting and 60s catalog/metrics caching (with clean in-isolate fallback when unbound).
5. **Object Storage (`STORAGE_BUCKET` binding, optional)** — **Cloudflare R2** for `/downloads/PI-TRADE-CONNECT-COMPLETE.zip` and `/downloads/PI-TRADE-CONNECT-WOOCOMMERCE-PLUGIN.zip`.
6. **Scheduled Maintenance (`[triggers] crons`)** — **Cloudflare Cron Triggers** (`*/15 * * * *`) expire stale `PENDING` payments, release expired `inventory_reservations` holds back to stock, purge expired sessions/WebAuthn challenges/reset tokens, and retry failed outbound webhooks.

*(Note: `server.ts` + `apps/api/` remain intact strictly for local Node preview / automated parity tests on `http://localhost:3000`.)*

---

## 2. Step-by-Step Cloudflare Provisioning & Deployment (Testnet)

### Step 1: Authenticate & Verify D1 Bindings
```bash
npx wrangler whoami
```
`wrangler.toml` preserves:
- Production Testnet DB: `pi-trade-connect-db` (`database_id = "58608f7e-4d97-40e6-89cc-cc107160110f"`)
- Isolated Preview DB: `pi-app-preview-db` (`preview_database_id = "74baa04d-21a6-4db7-a585-1e2af1d3f341"` and `[[previews.d1_databases]]`)

### Step 2: Back Up & Apply Versioned D1 Migrations (`0001..0013`)
**Mandatory before migrating a live database**: take a D1 backup first (see [Backup and Recovery](BACKUP_AND_RECOVERY.md)), then apply forward-only migrations:
```bash
# Always back up remote D1 before applying migrations
npx wrangler d1 export pi-trade-connect-db --remote \
  --output "./backups/d1-backup-$(date -u +%Y%m%d-%H%M%S).sql"

# Apply migrations to Testnet production or PR preview DB
npx wrangler d1 migrations apply pi-trade-connect-db --remote
# Or for PR preview D1:
npx wrangler d1 migrations apply pi-trade-connect-db --preview --remote
```

### Step 3: Optional Free KV Namespace & R2 Deliverables Storage
Uncomment `[[kv_namespaces]]` or `[[r2_buckets]]` in `wrangler.toml` only after creating the namespace/bucket (`npx wrangler kv namespace create KV_STORE` / `npx wrangler r2 bucket create pi-trade-connect-storage`).

### Step 4: Configure Independent Encrypted Worker Secrets
Production fails closed (`HTTP 503 SECURITY_CONFIGURATION_INCOMPLETE`) unless independent secrets are provisioned via Wrangler Secrets (never committed to `wrangler.toml` or git):
```bash
npx wrangler secret put SESSION_SECRET
npx wrangler secret put COOKIE_SECRET
npx wrangler secret put WEBHOOK_SIGNING_SECRET
npx wrangler secret put CREDENTIAL_ENCRYPTION_KEY
npx wrangler secret put PI_API_KEY
npx wrangler secret put PI_OAUTH_CLIENT_ID
```
Keep `PI_APP_ID = "trade-connect-pi-bcay"` and `PI_NETWORK_MODE = "testnet_live"` in `wrangler.toml [vars]`, keeping `ENABLE_HIGH_VALUE_PAYMENTS = "false"` and `ENABLE_CUSTODIAL_A2U_PAYOUTS = "false"`.

### Step 5: Build & Deploy Testnet (Requires Founder Approval)
```bash
npm ci
npm run lint
npm test
npm run security:scan
npm run env:check
npm run build
npm run worker:dry-run
npm run deploy:testnet
```

---

## 3. Isolated Mainnet Provisioning & Safe Deploy (`pi-app-mainnet`)
Do **not** deploy Mainnet until Pi Business KYB, Pi Developer Portal Mainnet review for `https://pi-trade-connect.site`, and isolated Mainnet secrets are ready:
- **Mainnet Worker configuration**: `wrangler.mainnet.toml` (`name = "pi-app-mainnet"`, `PI_NETWORK_MODE = "mainnet"`, `APP_URL = "https://pi-trade-connect.site"`, custom domain `routes` kept disabled until DNS & `/validation-key.txt` verification are confirmed)
- **Provisioned Mainnet D1 Database**: `pi-trade-connect-mainnet-db` (`database_id = "2749bf2c-6be3-4ea4-af22-2e03832bc0cc"`, `migrations_dir = "database/d1/migrations"`)
- **Example template & secret checklist**: `infrastructure/cloudflare/wrangler.mainnet.example.toml`, `infrastructure/cloudflare/.env.mainnet.example`
- **Isolated GitHub Actions workflows**:
  - Testnet deploy: `.github/workflows/deploy-testnet.yml` (`environment: testnet`, uses `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID`)
  - Testnet D1 migrations: `.github/workflows/d1-migrations.yml` (`pi-trade-connect-db`, `--config wrangler.toml`)
  - Mainnet D1 migrations: `.github/workflows/d1-migrations-mainnet.yml` (`pi-trade-connect-mainnet-db`, `--config wrangler.mainnet.toml`, `environment: mainnet-production`)
  - Mainnet deploy: `.github/workflows/deploy-mainnet.yml` (`environment: mainnet-production` with manual approval, uses isolated `CLOUDFLARE_MAINNET_API_TOKEN` / `CLOUDFLARE_MAINNET_ACCOUNT_ID`)
- **CLI isolated Mainnet migration guard, dry-run & fail-closed Mainnet deploy**:
  ```bash
  npm run d1:migrate:mainnet:check
  npm run worker:dry-run:mainnet
  # Only when explicitly approved for Mainnet database & Worker launch:
  MAINNET_MIGRATE_APPROVED=true MAINNET_READINESS_VERIFIED=true npm run d1:migrate:mainnet:remote
  MAINNET_DEPLOY_APPROVED=true MAINNET_WORKER_SECRETS_PROVISIONED=true npm run deploy:mainnet
  ```

---

## 4. Post-Deploy Verification & Rollback
- Verify `/validation-key.txt` (`HTTP 200`, exact 128-char plain text), `/api/v1/health` (`status: "healthy"`), and `/api/v1/config/public`.
- Roll back Worker deployments via `npx wrangler rollback --config wrangler.toml` (Testnet) or `npx wrangler rollback --config wrangler.mainnet.toml` (Mainnet), or D1 via Cloudflare D1 Time Travel / pre-migration SQL backup.
