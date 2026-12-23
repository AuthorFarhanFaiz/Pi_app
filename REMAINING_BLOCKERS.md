# REMAINING BLOCKERS — TRADE CONNECT PI

**Classification Standard**: Separates code fixes that are completed and verified locally (**CLOSED Locally**) from environment, infrastructure, credential, and live-device checks requiring owner execution (**BLOCKED** or **NOT TESTED**).

---

## Priority 1 — Required for Full Testnet Finalization Sign-Off

| # | Blocker | Status | Why Blocked in Container | Exact Owner Action Required |
|---|---|---|---|---|
| **1** | **Push Workspace Changes to GitHub Branch `fix/pi-payment-validation-recovery`** | **BLOCKED (Locally Complete)** | Workspace has no `.git` metadata/remote push token; PR #2 fixes + WooCommerce/pre-session/UID-binding/preview-CORS/test additions live locally in this workspace. | Sync these modified/added files to your local clone of `AuthorFarhanFaiz/Pi_app` on branch `fix/pi-payment-validation-recovery`, verify `git diff`, and `git push`. |
| **2** | **Run Preview CI Workflow (`pr2-testnet-preview.yml`) & Verify Isolated Preview D1 (`pi-app-preview-db`)** | **BLOCKED** | Container has no Cloudflare API token / GitHub Actions runner access. | Let `pr2-testnet-preview.yml` execute on push (or trigger manually via `workflow_dispatch`) and confirm `d1 migrations apply ... --preview --remote` + `wrangler preview` succeed against `pi-app-preview-db` (`74baa04d-...`). |
| **3** | **Inspect Production Testnet D1 (`pi-trade-connect-db`) Migration Status & Authorize Rollout** | **BLOCKED** | Container cannot query remote `pi-trade-connect-db` (`58608f7e-...`) and is prohibited from mutating production D1 without owner authorization & backup. | Export a verified D1 backup (`npx wrangler d1 export pi-trade-connect-db --remote --output backup.sql`), inspect `npx wrangler d1 migrations list pi-trade-connect-db --remote`, apply pending migrations (e.g., `0012`) only once ready, and deploy `pi-app` after preview verification. |
| **4** | **Live Mobile Pi Browser Real Test-Pi End-to-End Verification** | **BLOCKED** | Headless Linux sandbox has no Pi Browser mobile runtime or Test-Pi wallet, and live tests are not executed against production payments from here. | On the deployed preview or updated `https://testnet.pi-trade-connect.site`, test in Pi Browser: Pi Sign-In (`username wallet_address`), pre-login incomplete payment recovery, one real Test-Pi payment (`payerPiUid` + `metadata.orderId`), receipt + Explorer link, and WooCommerce plugin checkout if connected to a staging WP store. |
| **5** | **Rebuild R2 Download Archives (`npm run package:zips` / Upload if Using R2 `downloadsReady`)** | **OPTIONAL / BLOCKED** | Notice live `/api/v1/config/public` currently reports `downloadsReady: false` (`r2: false` in `/api/v1/health`). | If you want `/downloads/PI-TRADE-CONNECT-WOOCOMMERCE-PLUGIN.zip` active on Cloudflare Worker, run `npm run package:zips` locally and upload the updated WooCommerce plugin ZIP (containing today's fixes) to your R2 bucket. |

---

## Priority 2 — Required Before Mainnet Activation (Strictly Out of Testnet Scope)

| # | Blocker | Status | Why Blocked / Prohibited Now | Required Action Before Any Mainnet Release |
|---|---|---|---|---|
| **6** | **Separate Mainnet Worker, D1 Database & Domain Infrastructure** | **NOT TESTED** | Current `wrangler.toml` targets Testnet (`pi-app`, `testnet.pi-trade-connect.site`). | Provision a dedicated Mainnet Cloudflare Worker, separate Mainnet D1 database, independent 64-hex secrets, and Mainnet domain (`pi-trade-connect.site`). |
| **7** | **Pi Network Mainnet App Review & Business KYB Approval** | **NOT TESTED** | Requires live Mainnet `PI_API_KEY`, `PI_APP_ID`, `PI_OAUTH_CLIENT_ID`, and Pi Core Team approval. | Complete Pi Developer Portal Mainnet checklist and keep `ENABLE_CUSTODIAL_A2U_PAYOUTS="false"` & `ENABLE_HIGH_VALUE_PAYMENTS="false"` unless explicit custodial/financial licensing is obtained. |
| **8** | **Legal Operating Entity & Governing-Law Clause in Terms of Service** | **PENDING** | `HomeAndInfoPages.tsx` discloses non-custodial status and contact email (`author.farhanfaiz@gmail.com`) but leaves formal corporate entity & jurisdiction to be finalized before commercial Mainnet launch. | Add formal company/operator registration details and governing-law jurisdiction to `/privacy` and `/terms`. |
