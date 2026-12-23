# MAINNET READINESS REPORT — TRADE CONNECT PI (READ-ONLY ASSESSMENT)

> **STRICT POLICY**: No Mainnet deployments, Mainnet database migrations, Mainnet Pi Portal writes, or real Pi transactions were performed. This report reflects read-only source, configuration, legal/compliance copy, and security checks only.

---

## 1. Mainnet Go / No-Go Summary

| Readiness Area | Current Status | Notes |
|---|---|---|
| Mainnet Domain Branding & Policy Compliance (`pi-trade-connect.site`) | **PASS** | Brand name **TRADE CONNECT PI**; non-affiliation & non-custodial disclaimers present in `Footer.tsx` and `HomeAndInfoPages.tsx` |
| Non-Custodial & Risk Compliance Gates | **PASS** | `ENABLE_CUSTODIAL_A2U_PAYOUTS="false"` and `ENABLE_HIGH_VALUE_PAYMENTS="false"` enforced in `wrangler.toml`, `.env.example`, `config.ts`, `env.ts`, and `payments.ts` |
| Legal Disclosures (`/privacy`, `/terms`, Dispute Disclaimer) | **PASS** | `HomeAndInfoPages.tsx` accurately documents salted PBKDF2-SHA256 / scrypt password hashing, Pi OAuth vs wallet scope split, and every first-party `localStorage` and `sessionStorage` key |
| Separation of Testnet vs Mainnet Logic | **PASS** | `piSdkSandboxMode = mode !== 'mainnet'`; `testnet_live` and `mainnet` strictly reject `pi_sandbox_*` tokens/payment IDs, enforce `validateLivePiPaymentDto`, and require real `PI_API_KEY` |
| WooCommerce Plugin Mainnet Readiness (`v1.0.1`) | **PASS** (code review) | HPOS (`custom_order_tables`) + Checkout Blocks declared; updated to pass `payerPiUid`, `metadata.orderId`, Promises, `/cancel`, and `/reconcile`; HTTPS enforced for Mainnet `api_base_url` |
| Production Dependency Audit (`npm audit --omit=dev`) | **PASS** | `0` vulnerabilities found across production dependencies (`npm audit --omit=dev`) |
| Isolated Preview Configuration (`wrangler.toml`) | **PASS** | `preview_database_id` and `[[previews.d1_databases]]` isolate preview deployments to `pi-app-preview-db` (`74baa04d-...`), never touching production `pi-trade-connect-db` (`58608f7e-...`) or future Mainnet DBs |
| Pi Developer Portal Mainnet KYB & App Approval | **BLOCKED** | Requires owner Pi Business KYB completion, Mainnet `PI_APP_ID`, Mainnet `PI_API_KEY`, Mainnet `PI_OAUTH_CLIENT_ID` |
| Separate Mainnet Cloudflare Worker, D1 Database & Secrets | **BLOCKED** | Requires dedicated Mainnet Cloudflare Worker, separate Mainnet D1 database, custom Mainnet domain, and independent 64-hex secrets |
| Legal Operating Entity Governing Law & Jurisdiction Clause | **PENDING** | `Terms of Service` (`HomeAndInfoPages.tsx`) notes formal legal entity/jurisdiction details should be finalized prior to commercial Mainnet launch |

---

## 2. Detailed Non-Financial Mainnet Verification Results

### 2.1 Configuration & Mode Guardrails (Verified Safe)
- `wrangler.toml`:
  - `PI_NETWORK_MODE = "testnet_live"` (**Testnet only**, with `piSdkSandboxMode = true`; not Mainnet)
  - `ENABLE_CUSTODIAL_A2U_PAYOUTS = "false"` (**safe**)
  - `ENABLE_HIGH_VALUE_PAYMENTS = "false"` (**safe**)
  - `HIGH_VALUE_THRESHOLD_STROOPS = "10000000000"` (1,000 Pi), `SINGLE_TX_MAX_STROOPS = "50000000000"` (5,000 Pi), `REQUIRE_MANUAL_REVIEW_ABOVE_STROOPS = "5000000000"` (500 Pi)
- Worker (`apps/worker/src/pi-client.ts`) and Node (`packages/payment-core/src/pi-network-client.ts`):
  - `mainnet` mode sets `piSdkSandboxMode = false`, requires `"Pi Network"` (rejecting `"Pi Testnet"`), rejects `pi_sandbox_*` IDs/tokens unconditionally, and refuses mock fallback if `PI_API_KEY` is missing or a placeholder.
  - `apps/worker/src/config.ts` computes `mainnetCommercialReady` only when `mode === 'mainnet'`, `piKeyConfigured`, `piAppConfigured`, `!custodialA2uPayoutsEnabled`, and `errors.length === 0`.

### 2.2 Required Pre-Mainnet Actions (Do Not Activate Mainnet Until Complete)
1. **Complete Preview & Live Testnet E2E Sign-Off First**: Push the updated `fix/pi-payment-validation-recovery` branch, verify preview CI against `pi-app-preview-db`, deploy to Testnet after owner D1 migration verification, and verify one real mobile Pi Browser Test-Pi transaction end-to-end.
2. **Never Reuse Testnet `pi-app` / `pi-trade-connect-db` for Mainnet**: Provision a separate Mainnet Worker, Mainnet D1 database (`0001..0012` migrated), and separate `pi-trade-connect.site` DNS/secrets.
3. **Complete Pi Business KYB & Mainnet Portal Checklist**: Obtain Mainnet `PI_APP_ID`, `PI_API_KEY`, and `PI_OAUTH_CLIENT_ID` and keep `ENABLE_CUSTODIAL_A2U_PAYOUTS="false"` unless explicit custodial licensing is obtained.
4. **Finalize Registered Legal Entity & Jurisdiction Clause**: Add full company/operator jurisdiction text to Privacy Policy and Terms of Service before opening Mainnet checkout publicly.
