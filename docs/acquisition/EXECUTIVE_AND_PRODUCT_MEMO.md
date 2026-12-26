# TRADE CONNECT PI — Acquisition Data Room: Executive Memo, Architecture, IP, Domains & Operating Profile

**Document Set**: Acquisition Package Items `1–4` & `15–19` (see [Acquisition Package Index](ACQUISITION_PACKAGE_INDEX.md))  
**Asset Name**: TRADE CONNECT PI (`AuthorFarhanFaiz/Pi_app`)  
**Founder / Sole Creator**: Farhan Faiz (`author.farhanfaiz@gmail.com`)  
**Asset Stage**: Complete Production-Engineered Software Asset — **Pre-Revenue / Testnet-Live Stage**

---

## 1. Executive Summary (Item 1)

**TRADE CONNECT PI** is an edge-native, full-stack digital commerce marketplace, merchant operations suite, and WordPress/WooCommerce payment gateway purpose-built for the Pi Network ecosystem. Engineered to run entirely on **Cloudflare Workers + Cloudflare D1 + Workers Static Assets** (with full local **Node/Express + SQLite** parity for local development and automated regression testing), the platform solves a concrete problem for Pi Network merchants and developers: accepting verified 3-phase User-to-App Pi payments safely, tracking accrued seller earnings without custodial risk, preventing overselling under concurrent traffic, and bridging existing WooCommerce stores into Pi commerce.

### Why This Asset Is Technically Complete & Acquisition-Ready
- **Zero Server Maintenance Cost Base**: Edge Worker + D1 architecture runs cleanly inside Cloudflare's low-cost/free tier at pre-scale volumes (zero managed VPS/EC2/RDS overhead).
- **Financial Precision & Security First**: All monetary amounts are calculated in exact integer stroops (`1 Pi = 10,000,000 stroops`) via `decimal.js`, backed by `CHECK (quantity_available >= 0)` atomic oversell rollbacks, `idx_transactions_payment_type_unique`, SHA-256 hash-chained `audit_logs`, AES-256-GCM MFA/webhook secret encryption, WebAuthn biometric passkeys, and CSRF + fail-closed secret verification.
- **Verified Multi-Runtime Codebase**: `22` automated test files (`118` passing tests across unit, integration, security, Worker+D1, Express+SQLite, and E2E), TypeScript typecheck pass (`tsc --noEmit` + `tsc -p tsconfig.worker.json`), static secret scan (`0` findings), and `0` npm production dependency vulnerabilities.
- **Extensible Ecosystem Connectors**: Includes a turnkey WordPress/WooCommerce gateway plugin (`integrations/woocommerce/`, HPOS & Checkout Blocks ready) plus TypeScript/Python integration SDK examples (`integrations/sdk/`).

---

## 2. Product Overview & Feature Inventory (Items 2–3 & 5)

| Functional Area | Key Capabilities Delivered in Code | Primary Modules |
|---|---|---|
| **Global Buyer Marketplace** | Public category catalog (`src/pages/ExplorePage.tsx`), BARQ STORE storefront, search/filters, verified seller badges, structured purchase requests & seller offer matching (`packages/matching-engine/`) | `src/pages/ExplorePage.tsx`, `src/pages/CommercePages.tsx`, `packages/matching-engine/` |
| **3-Phase Pi Payment Engine** | Official Pi Platform API v2 `/approve`, `/complete`, `/cancel`, `/reconcile`; live DTO verification (`identifier`, `user_uid`, `metadata.orderId`, tolerance `<= 1e-7`, `txid`, `network`); linked `users.pi_uid` enforcement; pre-session incomplete payment queue | `apps/worker/src/routes/payments.ts`, `packages/payment-core/`, `src/lib/pi-sdk.ts` |
| **Merchant Studio (9 Sections)** | Onboarding & verification, storefront builder, atomic inventory products/services, order fulfillment, accrued net earnings & payouts ledger (`seller_payouts`), HMAC-SHA256 webhooks, API credentials, subscription & invoice views, WooCommerce plugin downloads | `src/pages/PortalPages.tsx`, `apps/worker/src/routes/merchants.ts` |
| **Admin Governance Console** | Strictly single-Super-Admin (`idx_single_super_admin`), step-up MFA governance, merchant verification approvals, payment reconciliation overrides, risk review queue, secret-free `/admin/config-status` diagnostic | `apps/worker/src/routes/admin.ts`, `src/pages/PortalPages.tsx` |
| **Identity, 2FA & Passkeys** | Standard browser Pi OAuth (`accounts.pinet.com`), native Pi Browser `Pi.authenticate` + `/v2/me` validation, email/password (`PBKDF2-SHA256` / `scrypt`), staged TOTP 2FA with step-replay guard & 10 single-use recovery codes, ES256 WebAuthn passkeys, forgot/reset password tokens | `apps/worker/src/routes/auth.ts`, `apps/worker/src/routes/webauthn.ts`, `src/pages/AccountAndAuthPage.tsx` |
| **TRADE CONNECT AI** | Read-only role-aware commerce guide across 10 platform knowledge domains, bounded prompt guards, secret redaction, D1 conversation persistence, optional Gemini / OpenAI gateway | `packages/ai-core/`, `apps/worker/src/routes/ai.ts`, `src/pages/AiAssistantPage.tsx` |
| **WooCommerce Plugin (`v1.0.1`)** | WordPress admin gateway settings, HPOS + Checkout Blocks support, Promise-based Pi SDK callbacks, `payerPiUid` + `metadata.orderId` forwarding, cancellation & reconciliation handlers | `integrations/woocommerce/` |

*(Full module-level references: [docs/ARCHITECTURE.md](../ARCHITECTURE.md), [docs/FEATURE_INVENTORY.md](../FEATURE_INVENTORY.md), [docs/API_REFERENCE.md](../API_REFERENCE.md), [docs/DATABASE_SCHEMA.md](../DATABASE_SCHEMA.md).)*

---

## 3. Intellectual Property, Brand & Domain Inventory (Items 4 & 15–16)

### 3.1 Codebase & Authorship IP
- **Repository**: `https://github.com/AuthorFarhanFaiz/Pi_app`
- **Original Software Modules**: React 19 TypeScript frontend (`src/`), Hono Cloudflare Worker API (`apps/worker/`), Express local parity API (`apps/api/`), shared financial/security/AI libraries (`packages/*`), 15 versioned Cloudflare D1 migrations (`database/d1/migrations/`) plus a separately maintained local SQLite migration track (`database/migrations/`), 22 Vitest test files (`tests/`), WooCommerce PHP/JS plugin (`integrations/woocommerce/`), documentation suite (`docs/`), and brand/demo video pipeline (`deliverables/`).
- **License Governance**: Core software is original work under Apache License 2.0 (`LICENSE`), while the WordPress/WooCommerce plugin in `integrations/woocommerce/` is cleanly isolated under GNU GPL v3 (`integrations/woocommerce/LICENSE.txt`) as required by the WordPress ecosystem (see [Third-Party License Inventory](THIRD_PARTY_LICENSE_INVENTORY.md)).

### 3.2 Domain & Routing Assets (Status: Registered & Controlled by Seller — Transferable via Registrar EPP/Push)
| Asset | Current Role | Environment Binding | Transferability |
|---|---|---|---|
| `pi-trade-connect.site` | Primary brand domain (reserved for commercial Mainnet) | Registrar DNS (not yet live-deployed) | **Transferable** via domain registrar push / EPP auth code |
| `testnet.pi-trade-connect.site` | Canonical Pi Testnet live deployment | Cloudflare Worker `pi-app` custom domain | **Transferable** (DNS CNAME/route re-pointed to Buyer Cloudflare account) |
| `https://pi-app.farhanfaiz-author.workers.dev` | Cloudflare account `workers.dev` fallback | Bound to seller's personal Cloudflare account | **Non-Transferable** (account-scoped subdomain; Buyer gets own `workers.dev` on deploy) |

---

## 4. Infrastructure, Accounts & Operating Cost Breakdown (Items 17–18)

| Resource / Service | Current Tier / Binding | Estimated Monthly Cost (Current Scale) | Handover Method |
|---|---|---|---|
| **Cloudflare Workers & Static Assets** | `pi-app` (`wrangler.toml`) | **$0/mo** (Free tier) or **$5/mo** (Workers Paid plan for higher limits) | Re-deploy code from repo to Buyer's Cloudflare account |
| **Cloudflare D1 Databases** | `pi-trade-connect-db` (Testnet), `pi-app-preview-db` (PR preview) | **$0/mo** (D1 free allowance: 5M reads/day, 100k writes/day, 5 GB) | Export D1 SQL snapshot (`wrangler d1 export`) or recreate fresh DB via `0001..0015` |
| **Cloudflare KV & R2 (Optional)** | Optional bindings (`KV_STORE`, `STORAGE_BUCKET`) | **$0/mo** (KV 100k reads/day free; R2 10 GB/mo free) | Buyer provisions optional bindings in their Cloudflare account |
| **GitHub Repository** | `AuthorFarhanFaiz/Pi_app` | **$0/mo** (GitHub Free) | Repository transfer or ZIP handover |
| **Custom Domain (`pi-trade-connect.site`)** | External DNS registrar | **~$10–$30/yr** renewal (varies by registrar) | Registrar domain push / EPP transfer |
| **Optional LLM Provider (AI Assistant)** | Gemini / OpenAI API key (`GEMINI_API_KEY`) | **$0/mo** at baseline (pay-per-token when enabled; built-in local guide requires $0) | Buyer supplies own API key if live LLM completions are desired |
| **Transactional Email (Future Prod)** | External SMTP/API (not bundled yet) | **$0–$20/mo** (e.g., Resend / Postmark free/starter tier) | Buyer connects API key before unattended production email resets |

**Total Current Operating Burn**: **~$1–$8/month** (domain amortization + optional $5 Cloudflare Workers Paid plan).

---

## 5. Known Technical & Commercial Limitations (Item 19)

For complete buyer transparency (full engineering detail in [docs/KNOWN_LIMITATIONS.md](../KNOWN_LIMITATIONS.md) and [REMAINING_BLOCKERS.md](../../REMAINING_BLOCKERS.md)):
1. **Pre-Revenue Stage**: Zero live Mainnet transaction volume, zero paying SaaS MRR, and no production Mainnet customer base at time of sale.
2. **Pi Mainnet KYB & Separate Portal App Not Transferable**: Pi Developer Portal Testnet slug (`trade-connect-pi-bcay`) is tied to the founder's Pi Pioneer identity and Testnet network. A buyer must register or obtain Pi Network approval/KYB under their own Pi Developer account for commercial Mainnet operation.
3. **Custodial A2U Payouts Disabled**: `ENABLE_CUSTODIAL_A2U_PAYOUTS="false"` by design; the platform records accrued seller payouts in `seller_payouts` cleanly without executing automated custody transfers.
4. **Outbound Email Mailer Not Bundled**: Password resets generate valid hashed 30-minute tokens in D1 (`password_reset_tokens`), but unattended public email delivery requires attaching a buyer email provider (Resend/Postmark/SES).
5. **WebAuthn inside Older Pi Browser WebViews**: Handled gracefully via capability detection (`detectWebAuthnCapabilities`) with Password, 2FA TOTP/Recovery, and Pi Sign-In always available as primary auth methods.
