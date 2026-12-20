# TRADE CONNECT PI — Official Pi Network Ecosystem & Developer Portal Submission Package

**Target Platform**: Pi Network Developer Portal (`pi://develop.pi` inside Pi Browser) & Pi App Studio / Pi Ecosystem Directory  
**Developer / Founder**: Farhan Faiz (`author.farhanfaiz@gmail.com`)  
**Repository**: `https://github.com/AuthorFarhanFaiz/Pi_app` (`fix/pi-payment-validation-recovery`)

---

## 1. Critical Official Pi Network Portal Rules (Current Verified Requirements)

1. **Permanent Testnet vs Mainnet App Separation**:
   - In the Pi Developer Portal (`pi://develop.pi`), network selection (**Pi Testnet** vs **Pi Mainnet**) is **permanent at app creation** and cannot be converted later.
   - Keep `trade-connect-pi-bcay` (`https://testnet.pi-trade-connect.site`) strictly as the **Pi Testnet** application.
   - When ready for Mainnet launch, register a **brand-new, separate Mainnet app** pointing to `https://pi-trade-connect.site`, backed by its own Cloudflare Worker (`infrastructure/cloudflare/wrangler.mainnet.example.toml`), separate Mainnet D1 database, and separate Mainnet `PI_API_KEY` / `PI_OAUTH_CLIENT_ID`.
2. **Domain Verification (`validation-key.txt`)**:
   - Pi Developer Portal requires your custom hosting URL to serve the exact verification token over HTTPS with `HTTP 200` and `text/plain` at `/validation-key.txt`.
   - Verified in this repository at `public/validation-key.txt` and confirmed live at `https://testnet.pi-trade-connect.site/validation-key.txt` (`HTTP 200`).
3. **Brand, Value & Non-Affiliation Compliance**:
   - App name and copy must **never** claim official Pi Network / Pi Core Team partnership, endorsement, or certification, and must **never** represent Test-Pi as possessing real-world monetary value.
   - Explicit non-affiliation and Test-Pi informational banners are built into `src/components/Footer.tsx` and `/privacy` / `/terms` (`src/pages/HomeAndInfoPages.tsx`).

---

## 2. Pi Developer Portal Form Copy (Testnet Submission Ready)

### 2.1 Basic App Identity
- **App Name**: `TRADE CONNECT PI`
- **App Slug (Existing Testnet App)**: `trade-connect-pi-bcay`
- **Category**: `Shopping` / `Commerce & Marketplace Utility`
- **Network**: `Pi Testnet` (for `https://testnet.pi-trade-connect.site`)
- **Primary Hosting URL**: `https://testnet.pi-trade-connect.site`
- **OAuth Redirect / Callback URI**: `https://testnet.pi-trade-connect.site/signin/callback`
- **Privacy Policy URL**: `https://testnet.pi-trade-connect.site/privacy`
- **Terms of Service URL**: `https://testnet.pi-trade-connect.site/terms`
- **Domain Verification File**: `https://testnet.pi-trade-connect.site/validation-key.txt`
- **Developer Support Contact**: `author.farhanfaiz@gmail.com`

### 2.2 Short Description (Directory Tagline — <= 120 characters)
> Global buyer-seller marketplace, merchant studio, and WooCommerce Pi checkout powered by verifiable 3-phase Test-Pi flows.

### 2.3 Detailed Description (Approved Ecosystem Copy)
> **TRADE CONNECT PI** is an independent commerce utility connecting Pi Pioneers, verified independent merchants, and WooCommerce storefronts in a unified buyer-seller marketplace.
>
> **Core Utility for Pioneers & Merchants:**
> - **Buyer Marketplace & Matchmaking**: Browse physical products and digital services by category, compare merchant trust ratings, submit structured purchase requests, and pay cleanly through Pi Browser using the official 3-phase User-to-App payment lifecycle (`approve` -> user signature -> blockchain `complete` + Pi Block Explorer link).
> - **Merchant Studio & Order Ledger**: Independent sellers can open storefronts, manage stock with atomic oversell protection, fulfill orders, track accrued net earnings in exact integer stroops (`1 Pi = 10,000,000 stroops`), and configure HMAC-SHA256 webhooks.
> - **WooCommerce Integration Plugin**: WordPress/WooCommerce merchants can install the included **TRADE CONNECT PI Gateway (`v1.0.1`)** (with High-Performance Order Storage and Checkout Blocks support) to accept authorized Pi payments at checkout.
> - **Read-Only AI Commerce Assistant**: Built-in multilingual commerce assistant (`TRADE CONNECT AI`) helps shoppers and sellers understand platform flows without ever reading secrets or executing transactions.
>
> *Disclaimer: TRADE CONNECT PI is an independent third-party application built by Farhan Faiz and is not affiliated with, endorsed by, or operated by the Pi Core Team or Pi Network. Test-Pi used on the Testnet environment has no real-world monetary value.*

---

## 3. Technical Configuration Checklist (`trade-connect-pi-bcay`)

| Portal / Backend Setting | Verified Value | Status |
|---|---|---|
| Hosting URL (`APP_URL`) | `https://testnet.pi-trade-connect.site` | **VERIFIED** (`wrangler.toml`) |
| `validation-key.txt` | Served from `public/validation-key.txt` | **VERIFIED Live (`HTTP 200`)** |
| Pi App Slug (`PI_APP_ID`) | `trade-connect-pi-bcay` | **VERIFIED** (`wrangler.toml`) |
| Network Mode (`PI_NETWORK_MODE`) | `testnet_live` (`sandbox: true` in Pi SDK) | **VERIFIED** (`wrangler.toml`) |
| Standard Browser OAuth | `https://accounts.pinet.com/oauth/authorize` (`username wallet_address`) | **VERIFIED** |
| Pi Browser Auth Endpoint | `POST /api/v1/auth/pi-sdk-login` (`/v2/me` validation + UID bind) | **VERIFIED** |
| 3-Phase Payment Lifecycle | `/payments/create` -> `/approve` -> `/complete` -> `/reconcile` | **VERIFIED (Automated Suite)** |
| Custodial A2U Flag (`ENABLE_CUSTODIAL_A2U_PAYOUTS`) | `"false"` (accrued non-custodial ledger only) | **VERIFIED** |
| High-Value Flag (`ENABLE_HIGH_VALUE_PAYMENTS`) | `"false"` | **VERIFIED** |
| Required Portal Secrets | `PI_API_KEY`, `PI_OAUTH_CLIENT_ID` via `wrangler secret put` | **OWNER VERIFY REMOTELY** |

---

## 4. App Icon, Media & Screenshot Submission Assets

- **Demo Video Asset**: `deliverables/final-video/` (`public/final-video.html`, storyboard in `deliverables/final-video/NARRATION_AND_STORYBOARD.md`, thumbnail `deliverables/final-video/TRADE_CONNECT_PI_FINAL_THUMBNAIL.jpg`).
- **App Icon & Storefront Screenshots (Required Upload Set in `pi://develop.pi`)**:
  Prepare crisp `1024x1024` PNG app icon (using the `#0B0D12` Obsidian + `#D4AF37` Gold emblem) plus **5 portrait/landscape screenshots** captured directly from `https://testnet.pi-trade-connect.site` inside Pi Browser once the latest PR #2 branch is deployed:
  1. **Hero & Global Marketplace** (`/` — Light Paper default + BARQ STORE storefront preview)
  2. **Pi Browser Checkout & 3-Phase Verification** (`/checkout` — showing Test-Pi amount + Pi Explorer receipt)
  3. **Merchant Studio & Accrued Earnings Ledger** (`/merchant` — products, orders, accrued payouts)
  4. **Buyer Portal & Security Center** (`/account` — Pi Identity link, TOTP 2FA QR, passkey option)
  5. **TRADE CONNECT AI Commerce Guide** (`/ai` — read-only buyer/merchant guidance)

---

## 5. Exact Step-by-Step Owner Submission Steps

### Phase A — Complete Testnet Deployment & Portal Check (`trade-connect-pi-bcay`)
1. Synchronize branch `fix/pi-payment-validation-recovery` to GitHub PR #2 and let `.github/workflows/pr2-testnet-preview.yml` verify the isolated preview against `pi-app-preview-db`.
2. Back up production Testnet D1 (`npx wrangler d1 export pi-trade-connect-db --remote`), run `npx wrangler d1 migrations apply pi-trade-connect-db --remote`, verify secrets (`npx wrangler secret list`), and deploy (`npx wrangler deploy`).
3. Open **Pi Browser** on mobile -> visit `https://testnet.pi-trade-connect.site` -> sign in via Pi Browser (`Pi.authenticate`), complete **1 full end-to-end Test-Pi U2A payment** (`0.5` or `1` Test-Pi), verify receipt + Pi Block Explorer link, and record the `txid`.
4. Open `pi://develop.pi` -> select **`trade-connect-pi-bcay`** -> confirm:
   - Domain validation passes (`validation-key.txt`).
   - Checklist step ("Make a Testnet Transaction") shows completed using the real Test-Pi transaction from Step 3.
   - Official category, descriptions (Section 2 above), Privacy/Terms URLs, icon, and screenshots are saved.
5. Submit the Testnet application / hackathon form using the live preview URL and demo video.

### Phase B — Separate Mainnet App Application (Future Commercial Release Only)
1. Provision a **new separate Pi Network Mainnet App** in `pi://develop.pi` pointing to `https://pi-trade-connect.site`.
2. Complete **Pi Business KYB / Pioneer KYC** as required by the Pi Developer Portal for Mainnet app listing.
3. Deploy the isolated Mainnet Worker using `infrastructure/cloudflare/wrangler.mainnet.example.toml` + `infrastructure/cloudflare/.env.mainnet.example` (never reusing Testnet `pi-app` or `pi-trade-connect-db`).
4. Complete the Pi Mainnet Developer Checklist **Ecosystem UI / Utility Review** and execute one controlled Mainnet smoke test before opening public Mainnet listings.
