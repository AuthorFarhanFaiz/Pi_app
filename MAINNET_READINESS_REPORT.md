# MAINNET READINESS REPORT — TRADE CONNECT PI (READ-ONLY ASSESSMENT)

> **STRICT POLICY**: No Mainnet deployments, Mainnet database migrations, Mainnet Pi Portal writes, or real Pi transactions were performed. This report reflects read-only source, configuration, legal/compliance copy, and security checks only.

---

## 1. Mainnet Go / No-Go Summary

| Readiness Area | Current Status | Notes |
|---|---|---|
| Mainnet Domain Branding & Policy Compliance (`pi-trade-connect.site`) | **PASS** | Brand name **TRADE CONNECT PI**; domain contains `"pi"` without mimicking official Pi trademark artwork; non-affiliation & non-custodial disclaimers present in `Footer.tsx` and `HomeAndInfoPages.tsx` |
| Non-Custodial & Risk Compliance Gates | **PASS** | `ENABLE_CUSTODIAL_A2U_PAYOUTS="false"` and `ENABLE_HIGH_VALUE_PAYMENTS="false"` enforced in `wrangler.toml`, `.env.example`, `config.ts`, `env.ts`, and `payments.ts` |
| Legal Disclosures (`/privacy`, `/terms`, Dispute Disclaimer) | **PASS** | Dedicated `Privacy Policy` (`privacySections`) & `Terms of Service` (`termsSections`) accessible from UI footer & `/privacy` / `/terms`, specifying Testnet boundaries, non-custodial status, and Pi OAuth vs wallet scope split |
| Separation of Testnet vs Mainnet Logic | **PASS** | `piSdkSandboxMode = mode !== 'mainnet'`; `testnet_live` and `mainnet` strictly reject `pi_sandbox_*` tokens/payment IDs and require real `PI_API_KEY` |
| WooCommerce Plugin Mainnet Readiness (`v1.0.1`) | **PASS** (code review) | HPOS (`custom_order_tables`) + Checkout Blocks declared in `integrations/woocommerce/pi-trade-connect.php`; zero hardcoded keys or sandbox bypasses |
| Production Dependency Audit (`npm audit --omit=dev` & `npm audit`) | **PASS** | `0` vulnerabilities across `398` packages (`dompurify` `3.5.1`, `wrangler` `4.173.1`, `hono` `4.13.22`) verified under Node `v22.23.5` |
| Package Lockfile Consistency (`npm ci --dry-run`) | **PASS** | `package-lock.json` cleanly synchronized with `package.json`; `npm ci --dry-run` exits `0` (`0` removed/changed drift) under Node `v22.23.5` |
| Pi Developer Portal Mainnet KYB & App Approval | **BLOCKED** | Requires owner Pi Business KYB completion, Mainnet `PI_APP_ID`, Mainnet `PI_API_KEY`, Mainnet `PI_OAUTH_CLIENT_ID` |
| Production Secrets & Separate Mainnet Worker/D1 Provisioning | **BLOCKED** | Requires dedicated Mainnet Cloudflare Worker/D1 environment (separate from `pi-app` Testnet) with 4 independent 64-hex secrets |
| Legal Operating Entity Governing Law & Jurisdiction Clause | **NOT TESTED / PENDING** | `Terms of Service` (`HomeAndInfoPages.tsx:1171`) explicitly notes governing-law/operator-jurisdiction clause is pending formal legal entity confirmation |

---

## 2. Detailed Non-Financial Mainnet Verification Results

### 2.1 Configuration & Mode Guardrails (Verified Safe)
- `wrangler.toml`:
  - `PI_NETWORK_MODE = "testnet_sandbox"` (**safe**; not flipped to Mainnet)
  - `ENABLE_CUSTODIAL_A2U_PAYOUTS = "false"` (**safe**)
  - `ENABLE_HIGH_VALUE_PAYMENTS = "false"` (**safe**)
  - `HIGH_VALUE_THRESHOLD_STROOPS = "10000000000"` (1,000 Pi), `SINGLE_TX_MAX_STROOPS = "50000000000"` (5,000 Pi), `REQUIRE_MANUAL_REVIEW_ABOVE_STROOPS = "5000000000"` (500 Pi)
- Worker (`apps/worker/src/pi-client.ts`) and Node (`packages/payment-core/src/pi-network-client.ts`):
  - `mainnet` mode sets `piSdkSandboxMode = false`, rejects `pi_sandbox_*` payment IDs and `pi_sandbox_token_*` tokens unconditionally, and refuses mock fallback if `PI_API_KEY` is missing or a placeholder.
  - `apps/worker/src/config.ts:715` computes `mainnetCommercialReady` only when `mode === 'mainnet'`, `piKeyConfigured`, `piAppConfigured`, `!custodialA2uPayoutsEnabled`, and `errors.length === 0`.

### 2.2 Compliance & Disclosure Review (`src/pages/HomeAndInfoPages.tsx`, `src/components/Footer.tsx`)
- **Identity & OAuth Accuracy**: Privacy section 6 (`HomeAndInfoPages.tsx:1027`) and Terms section 7 (`1105`) accurately document `username` and `wallet_address` scopes for Pi OAuth vs separate payment signing in Pi Browser.
- **Custody & Liability Boundaries**: Terms explicitly clarify the Platform is not a bank, payment institution, escrow agent, or custodian, and notes blockchain settlement finality.
- **Unlinking Safety Note**: Terms copy (`line 1094`) mentions unlinking Pi requires an account password configured first; backend implementation (`auth.ts:2652`) safely accepts either a password **or** an enrolled WebAuthn passkey so users are never locked out.

### 2.3 Required Pre-Mainnet Actions (Do Not Deploy Mainnet Until Complete)
1. **Do NOT flip the Testnet `pi-app` Worker or `pi-trade-connect-db` D1 database directly to Mainnet.** Provision a separate Mainnet Cloudflare Worker, separate Mainnet D1 database, and separate custom domain (`pi-trade-connect.site`).
2. Complete Pi Core Team Mainnet App Checklist + Business KYB and obtain Mainnet `PI_APP_ID`, `PI_API_KEY`, and `PI_OAUTH_CLIENT_ID`.
3. Preserve the synchronized `package-lock.json` (`npm ci` + `npm audit --omit=dev` = `0` vulnerabilities) on your online checkout and re-run `npm audit --omit=dev` cleanly prior to any Mainnet release.
4. Keep `ENABLE_CUSTODIAL_A2U_PAYOUTS="false"` unless explicit financial/custodial licensing is obtained.
5. Finalize legal entity details in Privacy Policy / Terms of Service before public Mainnet traffic.
