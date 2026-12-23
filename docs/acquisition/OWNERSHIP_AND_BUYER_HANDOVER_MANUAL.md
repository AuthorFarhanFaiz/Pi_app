# TRADE CONNECT PI — Ownership Verification & Buyer Handover Manual

**Acquisition Data Room Item `20` & Final Handover Section `14`**

---

## 1. Asset Ownership & Transferability Matrix

| Asset Category | Specific Item | Owner Action / Proof | Buyer Transferability |
|---|---|---|---|
| **Source Code & Git History** | `https://github.com/AuthorFarhanFaiz/Pi_app` (Apache-2.0 core; GPL-3.0 WooCommerce plugin) | Solely authored by **Farhan Faiz** (`LICENSE`); 40 permissive npm packages verified | **100% Transferable** via GitHub repository transfer or escrow-verified clean ZIP + IP Assignment Deed |
| **Custom Domain** | `pi-trade-connect.site` + `testnet.pi-trade-connect.site` subdomain | Registrar dashboard ownership verification + WHOIS/DNS TXT proof | **100% Transferable** via registrar domain push or unlocked EPP Authorization Code |
| **Demo Media & Documentation** | `docs/*`, `deliverables/final-video/*`, WooCommerce ZIP build scripts | Included directly in repository | **100% Transferable** with source IP |
| **Cloudflare Worker (`pi-app`) & D1 (`pi-trade-connect-db`)** | Tied to seller's personal Cloudflare account (`farhanfaiz-author.workers.dev`) | Account-level bindings | **Re-Provision Cleanly in Buyer Account** (Buyer receives fresh Cloudflare deployment + optional sanitized schema/seed SQL export; seller never transfers personal Cloudflare login) |
| **Seller Cryptographic Secrets** | `SESSION_SECRET`, `COOKIE_SECRET`, `WEBHOOK_SIGNING_SECRET`, `CREDENTIAL_ENCRYPTION_KEY` | Live only in seller Cloudflare Worker Secrets | **Never Transferred** — Buyer generates fresh independent 64-hex secrets via `openssl rand -hex 32` so zero prior tokens/credentials carry over |
| **Pi Network Portal App (`trade-connect-pi-bcay`) & `PI_API_KEY`** | Bound to seller's personal Pi Pioneer identity & Testnet registration | Pi Developer Portal (`pi://develop.pi`) | **Non-Transferable Platform Identity** — Buyer registers their own Pi Developer Portal Testnet/Mainnet app and completes KYB under Buyer's legal entity |

---

## 2. Escrow & Legal Pre-Close Verification Checklist (For Seller & Buyer)

Before closing via Escrow.com / Acquire.com Escrow:
1. **IP Assignment & Non-Compete / Source Warranty**: Execute standard Asset Purchase Agreement (APA) transferring exclusive copyright/IP in original repository files and custom domain `pi-trade-connect.site` (acknowledging Apache-2.0 notice + WooCommerce GPL-3.0-or-later plugin isolation).
2. **Codebase Inspection Period**: Buyer downloads clean source archive, runs `npm ci && npm run lint && npm test && npm run security:scan && npm run build` locally, and verifies all `81` tests pass with `0` secret hits and `0` production advisories.
3. **Domain Unlock & Escrow Transfer**: Seller unlocks `pi-trade-connect.site` at registrar, disables privacy lock if required for transfer, and supplies EPP code (or internal account push) inside escrow inspection window.
4. **Live Seller Decommission Plan**: Upon escrow release, Seller revokes Testnet secrets (`wrangler secret delete`), removes Seller's personal DNS routes from `testnet.pi-trade-connect.site`, and optionally keeps Testnet redirect or shuts down `pi-app` per APA schedule.

---

## 3. Step-by-Step Buyer Engineering Handover Runbook

### Step 1: Verify Downloaded Codebase Locally (10 Minutes)
```bash
unzip PI-TRADE-CONNECT-COMPLETE.zip
cd pi-trade-connect
npm ci
npm run lint
npm test
npm run security:scan
npm run env:check
npm run build
```

### Step 2: Provision Buyer's Own Cloudflare Infrastructure (Testnet Staging First)
```bash
npx wrangler login
npx wrangler d1 create pi-trade-connect-testnet-db
npx wrangler d1 create pi-trade-connect-preview-db
```
Update `database_id` and `preview_database_id` in `wrangler.toml`, update `APP_URL`, `WEBAUTHN_RP_ID`, `WEBAUTHN_ORIGIN`, and `ADMIN_CONTACT_EMAIL` / Super Admin governance owner if transferring operator email (note: `requireSuperAdminGovernance` checks the governance email in `apps/worker/src/routes/admin.ts` & `apps/api/src/routes/admin.ts` — update that constant cleanly to Buyer's Super Admin email before deploying).

### Step 3: Apply Migrations & Generate Fresh Cryptographic Secrets
```bash
npx wrangler d1 migrations apply pi-trade-connect-testnet-db --remote

# Generate 4 completely new independent 64-hex secrets (never reuse seller keys)
openssl rand -hex 32 | npx wrangler secret put SESSION_SECRET
openssl rand -hex 32 | npx wrangler secret put COOKIE_SECRET
openssl rand -hex 32 | npx wrangler secret put WEBHOOK_SIGNING_SECRET
openssl rand -hex 32 | npx wrangler secret put CREDENTIAL_ENCRYPTION_KEY
```

### Step 4: Register Buyer's Pi Developer Portal App & Bind Custom Domain
1. Point DNS for `testnet.pi-trade-connect.site` (and later `pi-trade-connect.site`) to Buyer's Cloudflare Zone.
2. In **Pi Browser -> `pi://develop.pi`**, register Buyer's **Testnet** app (and separately **Mainnet** app once Business KYB completes).
3. Put the verification token provided by Pi Portal into `public/validation-key.txt`, set `PI_APP_ID` in `wrangler.toml`, and upload secrets:
   ```bash
   npx wrangler secret put PI_API_KEY
   npx wrangler secret put PI_OAUTH_CLIENT_ID
   ```
4. Deploy Worker + Assets (`npm run build && npx wrangler deploy`) and verify `https://<your-domain>/validation-key.txt` + `/api/v1/health` return `HTTP 200`.

### Step 5: Provision Mainnet Separately When KYB Approved
Follow `infrastructure/cloudflare/wrangler.mainnet.example.toml` and `infrastructure/cloudflare/.env.mainnet.example` to launch Buyer's isolated Mainnet Worker + D1 database without ever sharing Testnet state. Attach Buyer's transactional email API key (`password_reset_tokens` delivery) and optional R2 bucket (`npm run package:zips` + `wrangler r2 object put`) for WooCommerce plugin self-service downloads.
