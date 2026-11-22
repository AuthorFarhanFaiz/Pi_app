# TRADE CONNECT PI — Merchant (Seller) Guide

## 1. Creating Your Store & Securing 2FA
1. Go to `/register`, choose **Sell on Pi**, enter your business details, and submit.
2. When opening `/merchant-dashboard`, merchants are required to complete **Two-Factor Authentication (2FA)** setup with an authenticator app (`TOTP`). Save your backup codes securely.
3. Follow the **5-Step Store Readiness Checklist** at the top of the Merchant Portal (`Two-Factor Enabled`, `First Listing Published`, `Payment Wallet Linked`, `Storefront or API Ready`, `KYB Submitted`).

## 2. Publishing Products & Services
Open the **Products & Services** tab in `/merchant-dashboard`:
- Select **Physical / Digital Product** or **Service / Deliverable**.
- Pick a live marketplace category, enter SKU/Title, price in Pi, optional discount percentage, and supported shipping/service regions.
- Newly published items appear immediately on `/marketplace` and inside your store's Active Listings list.

## 3. Managing Orders, Quotes & Disputes
- **Purchase Requests (`/marketplace?tab=matching`)**: Signed-in merchants see an inline **Send Quote** action on open shopper requests, letting you attach one of your listings and custom quote notes.
- **Orders & Disputes (`/merchant-dashboard?tab=orders`)**: Fulfill paid orders, inspect shopper dispute claims, submit formal **Merchant Responses**, or process refunds.

## 4. Storefronts, API Keys, WooCommerce & Recurring Billing
- **Storefronts & Domains**: Register authorized storefronts and link your Pi Browser wallet.
- **Developer API Keys & Webhooks**: Generate Bearer REST API keys (`tc_live_...`), reveal once, rotate/revoke anytime, and configure signed HMAC-SHA256 webhook endpoints with one-click test delivery.
- **WooCommerce (`/woocommerce`)**: Install the bundled WordPress/WooCommerce payment gateway ZIP (`PI-TRADE-CONNECT-WOOCOMMERCE-PLUGIN.zip`) supporting HPOS and Checkout Blocks.
- **Recurring Plans & Invoices (`/merchant-dashboard?tab=billing`)**: Create recurring Pi billing plans (`WEEKLY`, `MONTHLY`, `QUARTERLY`, `YEARLY`), issue itemized shopper invoices, or pay external Pi wallets with saved recipient presets.

## 5. Plans & Verification (`/merchant-dashboard?tab=plan`)
Compare and select `FREE`, `STARTER`, `PROFESSIONAL`, or `ENTERPRISE` commission tiers, and upload KYB verification references in **Verification & Security**.
