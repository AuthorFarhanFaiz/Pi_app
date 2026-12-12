# REMAINING BLOCKERS — TRADE CONNECT PI

**Classification Standard**: Strictly separates code defects that are fixed locally (**CLOSED**) from environment, infrastructure, credential, and regulatory blockers that require operator action outside this container (**BLOCKED** or **NOT TESTED**).

---

## Priority 1 — Must Be Completed Before Testnet Sign-Off

| # | Blocker | Status | Why Blocked in Container | Exact Operator Remediation |
|---|---|---|---|---|
| **1** | **Remote Cloudflare D1 (`pi-trade-connect-db`) Migration & Schema Verification** | **BLOCKED** | Container has no Cloudflare API token or Wrangler login session, so remote D1 state (`0001..0011`) could not be inspected or migrated remotely. | Run `npx wrangler d1 migrations list pi-trade-connect-db --remote` and `npx wrangler d1 migrations apply pi-trade-connect-db --remote`. |
| **2** | **Cloudflare Worker (`pi-app`) Secrets & Redeployment of Latest Auth Fixes** | **BLOCKED** | Live `https://testnet.pi-trade-connect.site` still runs the prior deployment without today's Chrome/Pi Browser detection fixes and WebAuthn 503 guards; secret existence on `pi-app` cannot be verified offline. | Provision independent 64-hex `SESSION_SECRET`, `COOKIE_SECRET`, `WEBHOOK_SIGNING_SECRET`, `CREDENTIAL_ENCRYPTION_KEY`, plus Testnet `PI_OAUTH_CLIENT_ID` and `PI_API_KEY` via `npx wrangler secret put <NAME> --name pi-app`, then run `npm run build && npx wrangler deploy`. |
| **3** | **Pi Developer Portal Testnet Configuration (`PI_OAUTH_CLIENT_ID`, `PI_APP_ID`, `PI_API_KEY`)** | **BLOCKED** | No live Pi Developer Portal credentials or registered OAuth redirect URIs are available locally. | Register `https://testnet.pi-trade-connect.site/signin/callback` (and `https://pi-app.farhanfaiz-author.workers.dev/signin/callback` if needed) in Pi Developer Portal Testnet settings; add `PI_APP_ID` to `wrangler.toml` and push `PI_OAUTH_CLIENT_ID` & `PI_API_KEY` as Worker secrets. |
| **4** | **GitHub Repository Push & CI Trigger** | **BLOCKED (Locally Fixed)** | `package-lock.json` sync (`npm ci --dry-run` exits `0`), `npm audit --omit=dev` (`0` vulns across `398` packages), `.gitignore` exclusions, and `public/assets/aistudio/` cleanup are completed locally under Node `v22.23.5`, but `.git` is absent inside this container. | Extract the clean `PI-TRADE-CONNECT-COMPLETE.zip` into your local Git clone, verify `git status` shows no `.aistudio/` or `*.zip`, run `npm ci && npm run lint && npm test && npm run security:scan && npm run build && npx wrangler deploy --dry-run`, and push to `main`. |
| **5** | **Live Browser, Hardware Passkey & Mobile Pi Browser E2E Testing** | **BLOCKED** | No Chromium/Playwright binary, hardware FIDO2/biometric authenticator, or mobile Pi Browser runtime exists in this headless Linux container. | After deploying Step 2, execute `MANUAL_TESTING_CHECKLIST.md` end-to-end across Desktop Chrome (`accounts.pinet.com` OAuth + hardware/OS Passkey) and Mobile Pi Browser (`Pi.authenticate` + Test-Pi 3-phase checkout). |

---

## Priority 2 — Required Before Mainnet Activation (Currently Out of Testnet Scope)

| # | Blocker | Status | Why Blocked / Prohibited Now | Required Action Before Any Mainnet Release |
|---|---|---|---|---|
| **6** | **Separate Mainnet Worker, D1 Database & Domain Infrastructure** | **NOT TESTED** | Current `wrangler.toml` points solely to Testnet (`pi-app`, `pi-trade-connect-db`, `testnet.pi-trade-connect.site`). | Provision a dedicated Mainnet Cloudflare Worker, separate Mainnet D1 database, independent secrets, and clean Mainnet `wrangler.mainnet.toml` (never reuse Testnet resources). |
| **7** | **Pi Network Mainnet App Review & KYB Approval** | **NOT TESTED** | Requires live Mainnet `PI_API_KEY`, `PI_APP_ID`, `PI_OAUTH_CLIENT_ID`, and Pi Core Team approval; also requires separate Merchant KYB verification policy if custodial/A2U payouts are ever enabled. | Complete Pi Developer Portal Mainnet checklist and keep `ENABLE_CUSTODIAL_A2U_PAYOUTS="false"` & `ENABLE_HIGH_VALUE_PAYMENTS="false"` unless licensed and explicitly approved. |
| **8** | **Legal Entity & Governing-Law Clause in Terms of Service** | **PENDING** | `src/pages/HomeAndInfoPages.tsx` provides complete Privacy Policy, Terms of Service, non-custodial disclosure, and `author.farhanfaiz@gmail.com` contact, but lacks formal registered company name / jurisdiction / governing-law clause needed for production commerce disputes. | Add registered business entity details, postal/registered address, and governing jurisdiction clause to Terms of Service prior to Mainnet launch. |
