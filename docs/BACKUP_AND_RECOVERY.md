# Backup and Recovery

## 1. Cloudflare D1 Backup & Time Travel (Production Testnet & Preview)

TRADE CONNECT PI runs on Cloudflare D1 (`pi-trade-connect-db` for Testnet; `pi-app-preview-db` for PR previews). Always create an explicit remote snapshot **before** applying schema migrations (`wrangler d1 migrations apply`) or performing administrative maintenance:

```bash
# 1. Export a full logical SQL snapshot of Cloudflare D1
npx wrangler d1 export pi-trade-connect-db --remote \
  --output "./backups/d1-pi-trade-connect-$(date -u +%Y%m%d-%H%M%S).sql"

# 2. Check current Time Travel bookmark for point-in-time recovery
npx wrangler d1 time-travel info pi-trade-connect-db

# 3. Restore to a specific RFC3339 timestamp or bookmark if rollback is required
npx wrangler d1 time-travel restore pi-trade-connect-db --timestamp="2026-04-12T00:00:00Z"
```

*(For isolated Mainnet infrastructure, replace `pi-trade-connect-db` with your dedicated Mainnet D1 database name defined in `infrastructure/cloudflare/wrangler.mainnet.example.toml`.)*

## 2. Local SQLite Online Hot Backup (Express Parity Dev/Preview)

When running the local Express + SQLite parity runtime (`server.ts`), SQLite uses WAL mode. Never copy a live `.db` file blindly while writes occur without using the SQLite backup API:

```bash
sqlite3 ./data/pi-trade-connect.db ".backup './backups/ptc-$(date -u +%Y%m%d-%H%M%S).db'"
```

## 3. R2 Object Storage & Secret Recovery

- **R2 Deliverables (`STORAGE_BUCKET`)**: Source archives (`PI-TRADE-CONNECT-COMPLETE.zip` and `PI-TRADE-CONNECT-WOOCOMMERCE-PLUGIN.zip`) are reproducible from version-controlled Git source via `npm run package:zips` and uploaded via `npx wrangler r2 object put`.
- **Encrypted Credentials & Secrets**: `SESSION_SECRET`, `COOKIE_SECRET`, `WEBHOOK_SIGNING_SECRET`, `CREDENTIAL_ENCRYPTION_KEY`, `PI_API_KEY`, and `PI_OAUTH_CLIENT_ID` live exclusively in Cloudflare Worker Secrets (`wrangler secret put`) and must be stored separately in the owner's encrypted password manager/vault. Never commit secrets, `.env` files, `.sql` data dumps, or `.db` snapshots to Git or export ZIP archives.

## 4. Retention & Periodic Recovery Verification

1. Retain encrypted D1 snapshots for at least **30 days** (and financial/audit records per applicable jurisdiction).
2. Restore snapshots into a non-production staging database (or local `DATABASE_PATH=./data/restore-test.db`) to verify:
   - `PRAGMA integrity_check;` returns `ok`.
   - `GET /api/v1/health` returns `status: "healthy"`.
   - `transactions`, `payments`, `seller_payouts`, and hash-chained `audit_logs` totals reconcile cleanly.
