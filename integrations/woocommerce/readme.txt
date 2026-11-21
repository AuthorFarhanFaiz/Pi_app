=== PI TRADE CONNECT — Pi Network Payment Gateway for WooCommerce ===
Contributors: pitradeconnect
Tags: pi network, woocommerce, payment gateway, ecommerce, hpos
Requires at least: 6.2
Tested up to: 6.7
Requires PHP: 8.1
Stable tag: 1.0.1
License: GPLv3 or later
License URI: https://www.gnu.org/licenses/gpl-3.0.html

Connect your WooCommerce store to authorized Pi Network payments with server-verified approval, blockchain completion, HPOS support, and signed webhooks.

== Description ==

PI TRADE CONNECT provides a production-oriented payment gateway for WooCommerce merchants who want to accept authorized Pi Network payments without editing source code.

Key capabilities:
* Server-verified 3-phase Pi payment lifecycle (Create -> Server Approve -> Server Complete).
* WooCommerce High-Performance Order Storage (HPOS) & Checkout Blocks compatible.
* HMAC-SHA256 webhook verification with replay window protection.
* Secret-redacted diagnostic logging and clean uninstall procedure.
* Clear Testnet vs. Mainnet environment separation.

== Installation ==

1. Upload `PI-TRADE-CONNECT-WOOCOMMERCE-PLUGIN.zip` via WordPress Admin -> Plugins -> Add New -> Upload Plugin.
2. Activate the plugin and navigate to WooCommerce -> Settings -> Payments -> PI TRADE CONNECT.
3. Enter your Store ID, Merchant API Key, and Webhook Signing Secret from your PI TRADE CONNECT Merchant Portal.
4. Test end-to-end in Pi Testnet before switching to Mainnet (requires Pi KYB & App Approval).
