# System Architecture — TRADE CONNECT PI

## 1. Runtime & Deployment Topology
TRADE CONNECT PI uses a **dual-parity modular monolith**:
1. **Primary Edge Runtime (`apps/worker/src/`)**: TypeScript + Hono REST API (`/api/v1/*`) deployed on Cloudflare Workers (`pi-app`), serving the Vite React SPA from Cloudflare Workers `[assets]` with `run_worker_first = ["/api/*", "/downloads/*"]`, persisting state in **Cloudflare D1** (`pi-trade-connect-db` in Testnet production, isolated `pi-app-preview-db` on PR previews), optional **Cloudflare KV** (`KV_STORE`), optional **Cloudflare R2** (`STORAGE_BUCKET`), **Cron Triggers** (`scheduled()` every 15 minutes), and **Cloudflare Queues** (`queue()`).
2. **Local Compatibility Mirror (`apps/api/src/` + `server.ts`)**: Node.js + Express + `better-sqlite3` API serving local development on port `3000` and verifying cross-runtime parity in automated integration tests.

---

## 2. Codebase Directory Structure
| Path | Responsibility |
| :--- | :--- |
| `src/` | React 19 + TypeScript + Tailwind CSS SPA (`CartProvider`, `CartDrawer`, `Navbar`, `CommercePages`, `MerchantPortalPage`, `AdminPortalPage`, `AiAssistantPage`, `ui.tsx`) |
| `apps/worker/src/` | Cloudflare Worker entrypoint, CORS/security headers, Hono routes (`auth`, `merchants`, `commerce`, `payments`, `admin`, `ai`), Web Crypto utilities, Pi v2 API client, Cron & Queue handlers |
| `apps/api/src/` | Express parity routes, middleware, and runtime environment config |
| `packages/shared/src/` | Shared enums & DTOs (`types.ts`), Pi constants (`pi-constants.ts`), block explorer helpers (`blockchain.ts`), `MerchantConnector` adapters (`merchant-connector.ts`), validated order state machine (`order-lifecycle.ts`) |
| `packages/payment-core/` | Exact integer stroops math (`decimal-money.ts`), commission calculation (`commission-engine.ts`), payment state machine (`state-machine.ts`), SQLite migration runner (`migrate.ts`) |
| `packages/matching-engine/` | Buyer purchase request <-> seller listing matching engine |
| `packages/security/` | Shared risk scoring & Node cryptographic primitives |
| `packages/ai-core/` | Read-only role-aware Commerce AI knowledge base & provider adapters |
| `database/d1/migrations/` & `database/migrations/` | Forward-only additive SQL migrations `0001..0015_*.sql` |
| `integrations/` | WooCommerce WordPress payment gateway plugin (`woocommerce/`) and TypeScript/PHP client SDKs (`sdk/`) |
| `tests/` | Unit (`tests/unit/`), integration (`tests/integration/`), security regression (`tests/security/`), and E2E (`tests/e2e/`) suites |

---

## 3. End-to-End Commerce & Data Flow
1. **Catalog Ingestion & Sync**: Merchants create products manually, dry-run/bulk-import CSV feeds, or connect stores via `MerchantConnector` (`WooCommerceConnector`, `ShopifyConnector`, `CustomApiOrFeedConnector`). Updates are recorded in `merchant_store_connectors` and `synchronization_jobs`; delta updates arrive via HMAC-signed `/connector-webhook` or scheduled/manual `/sync`.
2. **In-App Discovery & Cart**: Shoppers filter unified `/api/v1/commerce/listings` by search query, category, availability status, or merchant, select product variants/SKUs, and add items to persistent `shopping_carts` / `cart_items` (`X-Cart-Session` guest session seamlessly merged on login).
3. **Cart Checkout & Atomic Stock Holds**: `POST /api/v1/commerce/orders/checkout-cart` groups items by merchant, verifies stock & recalculates prices server-side, atomically decrements `inventory.quantity_available` into `reserved_quantity`, inserts 30-minute `inventory_reservations` holds, creates merchant-isolated `orders` + `order_timeline_events`, and clears the cart.
4. **Pi Payment & Settlement**: Each order runs through `POST /api/v1/payments/create -> /approve -> /complete`, validating live Pi API DTOs, committing active `RESERVED` holds (`COMMITTED`), recording double-entry `transactions`, `commissions`, and non-custodial `seller_payouts`, and advancing `orders.lifecycle_stage` to `PAID`.
5. **Fulfillment, Tracking & Returns**: Merchants progress orders through `CONFIRMED -> PROCESSING -> READY_FOR_SHIPMENT -> SHIPPED -> IN_TRANSIT -> OUT_FOR_DELIVERY -> DELIVERED` with carrier/tracking/ETA in `order_shipments`. Buyers view chronological `order_timeline_events` and submit `return_requests`, which merchants review (`APPROVE`, `REJECT`, `MARK_RETURNED`, `LINK_REFUND`) with honest `REFUND_PENDING` -> verified TXID -> `REFUNDED` tracking.
