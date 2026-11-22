# TRADE CONNECT PI — User Overview Guide

Welcome to **TRADE CONNECT PI**, a global commerce marketplace and Pi payment checkout network running on Cloudflare Workers and Cloudflare D1.

## 1. Quick Start by Role

| Role | Where to Start | Key Tasks |
|---|---|---|
| **Shopper (Buyer)** | `/` or `/marketplace` | Browse products/services, check out with Pi, download receipts, request refunds, leave verified reviews, post custom purchase requests |
| **Merchant (Seller)** | `/register` (choose *Sell on Pi*) -> `/merchant-dashboard` | Enable 2FA, publish products/services, manage store orders & disputes, configure WooCommerce or REST API webhooks |
| **Administrator** | `/admin` (restricted to `ADMIN` / `SUPER_ADMIN`) | Verify business KYB applications, arbitrate disputes, audit environment safety gates, verify SHA-256 audit chain |

## 2. Privacy Controls
Click the **Eye toggle** in the navigation bar or mobile bar to turn on **Privacy Mode**. Privacy Mode blurs Pi balances, order amounts, and invoice figures when sharing your screen or browsing in public.

## 3. Session Safety
Signed-in accounts include an automatic **inactivity safeguard** (`IdleSessionManager`). You can adjust your preferred timeout window (for example, 10–30 minutes) from your Account settings or sign-out menu.

## 4. Related Role Guides
- [Buyer Guide](./BUYER_GUIDE.md)
- [Merchant Guide](./MERCHANT_GUIDE.md)
- [Admin Guide](./ADMIN_GUIDE.md)
- [Feature Inventory](./FEATURE_INVENTORY.md)
- [Known Limitations](./KNOWN_LIMITATIONS.md)
