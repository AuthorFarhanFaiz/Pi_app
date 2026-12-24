# Release Notes — TRADE CONNECT PI (Pi Next 2026 Final Readiness Release)

## Summary
This release upgrades TRADE CONNECT PI from an external-checkout redirect/gateway model into a unified, merchant-first in-app Pi commerce platform addressing Pi Developer Support's midpoint review across **In-App Commerce**, **Merchant Inventory Sync**, **Complete Order Lifecycle & Returns**, and **Production Pi Integration Architecture**.

---

## Key Changes Delivered

### 1. Database Schema Migration (`0013_commerce_cart_sync_lifecycle.sql`)
- Purely additive forward-only migration synced across `database/d1/migrations/` and `database/migrations/`.
- Extends `products` (`availability_status`, `source_type`, `external_product_id`, `external_store_id`, `variants_json`, `attributes_json`, `last_synced_at`) and `orders` (`lifecycle_stage`, `shipping_address_json`, `estimated_delivery_at`, `confirmed_at`, `shipped_at`, `delivered_at`).
- Adds `shopping_carts`, `cart_items`, `inventory_reservations`, `merchant_store_connectors`, `synchronization_jobs`, `order_shipments`, `order_timeline_events`, and `return_requests` with indexes.

### 2. Shared Connector & Order State Machine (`packages/shared/src/`)
- **`merchant-connector.ts`**: Standardized `MerchantConnector` interface, `WooCommerceConnector`, `ShopifyConnector`, `CustomApiOrFeedConnector`, `parseCsvCatalogItems`, `deriveAvailabilityStatus`, `sanitizeHttpsImageUrl`, and `isAllowedConnectorTargetUrl` SSRF guard.
- **`order-lifecycle.ts`**: 19-stage `OrderLifecycleStage` state machine (`validateLifecycleTransition`, `getAllowedMerchantNextStages`, `isOrderEligibleForReturn`, `mapLifecycleStageToLegacyOrderStatus`).

### 3. Backend Worker D1 + Express SQLite Parity (`apps/worker/`, `apps/api/`)
- **Cart & Checkout**: Persistent `/api/v1/commerce/cart*` endpoints (supporting guest `X-Cart-Session` merging automatically on login) and `POST /api/v1/commerce/orders/checkout-cart` with server-side pricing, per-merchant order isolation, and atomic 30-minute `inventory_reservations` holds (released cleanly on cancel, reconciliation, or Worker Cron expiry).
- **Payment Settlement Parity**: `/api/v1/payments/complete` verifies and commits active `inventory_reservations` holds atomically, emits `PAID` timeline events, and preserves non-custodial `seller_payouts` ledger accounting.
- **Merchant Sync & Webhooks**: Connector configuration (`GET`/`PUT /stores/:id/connector`), remote handshake (`/authenticate`), CSV dry-run/bulk import (`UPDATE`/`SKIP`), `/sync` (`FULL_IMPORT`, `INVENTORY_SYNC`, `PRICE_SYNC`), pre-auth HMAC webhook delta updates (`/connector-webhook`), and bounded retries (`max_retries = 3`). Partial delta updates use `COALESCE` so existing variants/attributes remain intact.
- **Order Lifecycle & Returns**: Merchant `PATCH /orders/:orderId/lifecycle` with carrier/tracking/ETA persistence, buyer `POST /orders/:id/returns`, merchant `POST /returns/:returnId/decision` linking honestly to `REFUND_PENDING`, and Admin `syncJobs` + `returnRequests` monitoring in `/api/v1/admin/overview`.

### 4. Frontend Storefront, Cart Drawer & Merchant/Buyer Portals (`src/`)
- Added `CartProvider` (`src/lib/cart.tsx`), slide-over `CartDrawer` (`src/components/CartDrawer.tsx`), `Navbar` Cart trigger, and sequential multi-merchant Pi checkout queue in `App.tsx`.
- Enhanced `CommercePages.tsx` with unified SKU/variant/availability browsing, interactive variant selection, "Add to Cart", **Track Order** modal (timeline + carrier/tracking), and **Request Return** modal.
- Enhanced `MerchantPortalPage.tsx` with CSV Bulk Importer, Storefront Connector & Sync Job Retry table, Order Lifecycle/Shipment modal, and Return Requests (RMA) review panel, plus Admin monitoring tables in `AdminPortalPage.tsx`.
