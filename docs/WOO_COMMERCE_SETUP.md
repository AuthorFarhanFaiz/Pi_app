# WooCommerce Plugin Setup Guide

## Installation via WordPress Admin
1. Obtain `PI-TRADE-CONNECT-WOOCOMMERCE-PLUGIN.zip` (either from `/downloads/PI-TRADE-CONNECT-WOOCOMMERCE-PLUGIN.zip` or `npm run package:zips`).
2. Log in to WordPress Admin -> **Plugins -> Add New -> Upload Plugin**.
3. Upload the ZIP and click **Activate Plugin**.
4. Navigate to **WooCommerce -> Settings -> Payments -> PI TRADE CONNECT**.
5. Configure:
   - **Environment**: `Pi Testnet (Sandbox Verification)` for testing.
   - **API Base URL**: HTTPS URL of your PI TRADE CONNECT backend (HTTPS is enforced by validation when Mainnet mode is selected).
   - **Merchant Store ID**: Store ID from Merchant Dashboard -> Connected Stores.
   - **Merchant API Key**: Secret key from Merchant Dashboard -> API Keys.
   - **Webhook Signing Secret**: Per-endpoint `whsec_*` secret generated in Merchant Dashboard -> Webhooks.
6. In PI TRADE CONNECT Merchant Portal, register webhook URL:
   `https://your-woocommerce-store.com/?wc-api=ptc_pi_webhook`

## Security & Compatibility
- WordPress 6.2 – 6.7
- WooCommerce 8.0 – 9.4 (including HPOS `custom_order_tables` and Cart/Checkout Blocks)
- PHP 8.1+
- Plugin license header: `GPL-3.0-or-later` (compatible with WordPress/WooCommerce GPL requirements and Apache-2.0 core platform licensing).
- AJAX checkout endpoints enforce WordPress nonces (`ptc_pi_checkout`), WooCommerce `$order->get_order_key()` verification, and `$order->needs_payment()` state guards.
