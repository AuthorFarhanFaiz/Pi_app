# TRADE CONNECT PI — Shopper (Buyer) Guide

## 1. Browsing & Filtering the Marketplace (`/marketplace`)
- Use the **Category strip** on the Home, Explore (`/explore`), or Marketplace (`/marketplace`) pages to filter offerings (for example `/marketplace?cat=<category-id>`).
- Narrow down results using **Keyword search**, **Item Type** (`All Items`, `Products`, `Services`), and **Price sorting** (`Low -> High` or `High -> Low`).
- Click **Inspect** on any listing to review verified seller details, available delivery regions, stock or billing unit, and choose quantity before checking out.

## 2. Posting a Custom Purchase Request (`/marketplace?tab=matching`)
If you cannot find a specific product or custom service:
1. Open the **Purchase Requests** tab on `/marketplace`.
2. Describe what you need, set your category and target budget in Pi, and click **Post Purchase Request**.
3. Verified merchants can submit quotes directly to your request, which appear in **My Offers** so you can **Accept & Pay in Pi** in one click.

## 3. Completing a Pi Checkout (`/checkout`)
1. Review your itemized order total (subtotal + any applicable platform fee/discount) across the 3-step checkout progress indicator.
2. For orders of **100 Pi or more**, complete the **Biometric Passkey (WebAuthn) Step-Up** check if prompted.
3. Click **Pay with Pi Wallet** inside Pi Browser (or use the Testnet Sandbox checkout controls when `PI_NETWORK_MODE=testnet_sandbox` is active).
4. Once `/api/v1/payments/complete` verifies the blockchain transaction (`txid`), you are redirected to `/confirmation` with a printable receipt.

## 4. Orders, Receipts, Refunds, Disputes & Reviews (`/transactions`)
Inside **Orders & Wallet (`/transactions`)**, shoppers can:
- Switch **Transactions**, **Disputes**, **Saved Sellers**, and **Invoices** sub-tabs.
- **Download CSV or PDF Receipts** with a date range selector.
- **Scan QR Pay Links** with the camera or file QR scanner (`QrScannerModal`).
- **Save Private Notes** on orders and **Bookmark Favorite Sellers**.
- **Request a Refund** or **Open a Dispute** if an order is undelivered or not as described.
- **Rate Completed Purchases** (1–5 stars + written review) on paid/fulfilled orders via `/api/v1/payments/reviews`.
