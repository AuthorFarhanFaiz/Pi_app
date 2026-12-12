# DEPLOYMENT AND ROLLBACK GUIDE — TRADE CONNECT PI

**Scope**: Safe Testnet Deployment for Cloudflare Worker (`pi-app`), Cloudflare D1 (`pi-trade-connect-db`), Secrets Provisioning, Post-Deploy Smoke Checks, and Rollback Procedures  
**Environment Boundary**: **TESTNET ONLY** (`https://testnet.pi-trade-connect.site` / `https://pi-app.farhanfaiz-author.workers.dev`). Do **NOT** deploy Mainnet or modify `PI_NETWORK_MODE=mainnet` on `pi-app`.

---

## 1. Pre-Deployment Verification (Local Gate)

All checks below ran locally after the final code changes and passed:

```bash
node -v                # v22.23.5 (>= 22.19) -> PASS
npm ci --dry-run       # package-lock.json synced (0 drift) -> PASS
npm audit --omit=dev   # 0 vulnerabilities across 398 packages -> PASS
npm run lint           # TypeScript strict check (app + tsconfig.worker.json) -> PASS
npm test               # 11 test files, 51 tests passed (21.45s) -> PASS
npm run security:scan  # Zero leaked keys or hardcoded secrets -> PASS
npm run build          # Vite production bundle into ./dist (31 files) -> PASS
npm run worker:dry-run # wrangler 4.173.1 dry-run (3199.14 KiB / gzip 524.17 KiB) -> PASS
```

When running in your fresh local Git checkout or GitHub Actions, run `npm ci` to perform a clean deterministic install from the synchronized `package-lock.json`.

---

## 2. Cloudflare Worker Secrets Verification & Provisioning (`pi-app`)

Every production secret below MUST exist on Worker `pi-app` and must use independent 64-hex cryptographically random values (`openssl rand -hex 32`). Reusing `SESSION_SECRET` as `COOKIE_SECRET` or omitting secrets triggers `503 SECURITY_CONFIGURATION_INCOMPLETE` on sensitive routes.

```bash
# Inspect currently configured secret names (never prints secret values)
npx wrangler secret list --name pi-app

# Generate and upload required independent cryptographic secrets if missing:
openssl rand -hex 32 | npx wrangler secret put SESSION_SECRET --name pi-app
openssl rand -hex 32 | npx wrangler secret put COOKIE_SECRET --name pi-app
openssl rand -hex 32 | npx wrangler secret put WEBHOOK_SIGNING_SECRET --name pi-app
openssl rand -hex 32 | npx wrangler secret put CREDENTIAL_ENCRYPTION_KEY --name pi-app

# Pi Network Testnet Portal credentials (REQUIRED for real Testnet Pi OAuth & Pi Wallet):
npx wrangler secret put PI_OAUTH_CLIENT_ID --name pi-app
npx wrangler secret put PI_API_KEY --name pi-app

# Optional: Gemini assistant key
npx wrangler secret put GEMINI_API_KEY --name pi-app
```

> **Note on `PI_APP_ID`**: In `wrangler.toml`, `[vars].PI_APP_ID` is currently `""`. Set `PI_APP_ID = "<your-testnet-pi-app-id>"` in `wrangler.toml` (or push as secret) once ready for live Testnet Pi SDK payments, and configure `PI_NETWORK_MODE`:
> - Use `"testnet_sandbox"` to allow sandbox walkthrough harness alongside OAuth when testing without live Pi API transactions.
> - Use `"testnet_live"` once both `PI_API_KEY` and `PI_APP_ID` are set for end-to-end Test-Pi wallet testing inside Pi Browser.

---

## 3. Remote D1 Migration & Worker Deployment (`pi-app` / `pi-trade-connect-db`)

```bash
# Step 1: Capture D1 timestamp BEFORE applying migrations for instant rollback reference
date -u +"%Y-%m-%dT%H:%M:%SZ"

# Step 2: Inspect pending migrations on Testnet D1
npx wrangler d1 migrations list pi-trade-connect-db --remote

# Step 3: Apply any pending migrations forward-only (0001..0011)
npx wrangler d1 migrations apply pi-trade-connect-db --remote

# Step 4: Build fresh assets & dry-run bundle
npm run build
npm run worker:dry-run

# Step 5: Deploy Worker + static ./dist assets to Testnet
npx wrangler deploy
```

---

## 4. Post-Deployment Verification (Required Immediately After Deploy)

Run against both `https://testnet.pi-trade-connect.site` and `https://pi-app.farhanfaiz-author.workers.dev`:

```bash
# 1. Health & Runtime Readiness
curl -sS https://testnet.pi-trade-connect.site/api/v1/health | jq
# Expect: status="healthy", configReady=true, d1=true, missingSchema=false

# 2. Public Auth / Passkey / Pi OAuth Readiness
curl -sS https://testnet.pi-trade-connect.site/api/v1/config/public | jq
# Expect: piNetworkMode="testnet_sandbox" (or "testnet_live"),
#         piOauthReady=true, piOauthConfigured=true,
#         securitySecretsReady=true, webauthnOrigin="https://testnet.pi-trade-connect.site"

# 3. Verify Pi OAuth Start URL & Scopes
curl -sS -X POST https://testnet.pi-trade-connect.site/api/v1/auth/pi-oauth/start | jq
# Expect: authorizeUrl starts with "https://accounts.pinet.com/oauth/authorize"
#         and scope contains "username%20wallet_address" (NEVER "payments")

# 4. Verify CSP Response Headers Allow Pi Domains
curl -sI https://testnet.pi-trade-connect.site/signin | grep -i content-security-policy
# Expect: accounts.pinet.com and sandbox.minepi.com present in connect-src and frame-src
```

---

## 5. Rollback Procedures (Testnet)

### A. Roll Back Cloudflare Worker Code / Assets
```bash
# List recent deployments and pick the last healthy version ID
npx wrangler deployments list --name pi-app

# Roll back immediately to the previous stable Worker version
npx wrangler rollback --name pi-app
```

### B. Roll Back Cloudflare D1 (`pi-trade-connect-db`) Using Time Travel
All migrations (`0001..0011`) are additive/non-destructive and backwards-compatible with existing data. If data corruption occurs after deployment, restore D1 using Cloudflare D1 Time Travel to the UTC timestamp recorded in Step 1:

```bash
npx wrangler d1 time-travel info pi-trade-connect-db
npx wrangler d1 time-travel restore pi-trade-connect-db --timestamp="YYYY-MM-DDTHH:MM:SSZ"
```

---

## 6. Mainnet Isolation Rules

- **Never** run `npx wrangler deploy` against `pi-app` or migrate `pi-trade-connect-db` with Mainnet values.
- Mainnet requires a separate `wrangler.mainnet.toml` (or distinct environment block) with:
  - Distinct Worker name (e.g., `pi-app-mainnet`)
  - Distinct D1 database ID (never `58608f7e-4d97-40e6-89cc-cc107160110f`)
  - Distinct custom domain containing `"pi"` and matching `APP_URL`, `ALLOWED_ORIGINS`, `WEBAUTHN_RP_ID`, and `WEBAUTHN_ORIGIN`
  - Separate independent cryptographic secrets (`SESSION_SECRET`, `COOKIE_SECRET`, `WEBHOOK_SIGNING_SECRET`, `CREDENTIAL_ENCRYPTION_KEY`) and Mainnet `PI_API_KEY`, `PI_APP_ID`, `PI_OAUTH_CLIENT_ID`
  - Explicit operator sign-off after Pi Business KYB and Mainnet App Review
