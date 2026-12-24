# Inventory Synchronization & Oversell Protection — TRADE CONNECT PI

## 1. Synchronization Pipeline
Inventory synchronization keeps the TRADE CONNECT PI unified catalog aligned with connected merchant stores across three paths:
1. **Webhook Delta Sync (`POST /api/v1/merchants/stores/:id/connector-webhook`)**: Validates `X-PTC-Timestamp` (300s replay window) and `X-PTC-Signature` (`sha256=<HMAC>`) against the per-store encrypted `webhook_secret_enc`, parses platform payloads via `connector.handleWebhook()`, updates SKU stock/availability/price atomically, and records an audit trail in `synchronization_jobs`.
2. **Pull Synchronization (`POST /api/v1/merchants/stores/:id/sync`)**: Executes `FULL_IMPORT`, `INVENTORY_SYNC`, or `PRICE_SYNC` via the configured `MerchantConnector` (remote API fetch or merchant-pushed structured payload).
3. **CSV / Structured Feed Import (`POST /api/v1/merchants/stores/:id/import-csv`)**: Supports `dryRun: true` preflight inspection and bulk import with duplicate SKU conflict handling (`UPDATE` existing SKU vs `SKIP` existing SKU).

---

## 2. Field Preservation & Availability Derivation
- **Availability Derivation (`deriveAvailabilityStatus`)**:
  - `DISCONTINUED` when `is_active === 0`
  - `OUT_OF_STOCK` when `quantity_available <= 0`
  - `LOW_STOCK` when `quantity_available > 0 && quantity_available <= 5`
  - `IN_STOCK` when `quantity_available > 5`
- **Partial Delta Safety**: When a stock-only or partial webhook omits `variants` or `attributes`, `UPDATE products` uses `COALESCE(?, variants_json)` / `COALESCE(?, attributes_json)` so rich variant options and product attributes are never accidentally wiped.

---

## 3. Synchronization Jobs & Bounded Retries (`synchronization_jobs`)
Every import, sync, and webhook execution logs a row in `synchronization_jobs`:
- Fields: `sync_type`, `source_mode` (`MANUAL`, `WEBHOOK`, `POLL`, `CSV`), `status` (`PENDING`, `RUNNING`, `SUCCEEDED`, `PARTIAL`, `FAILED`), `items_processed`, `items_created`, `items_updated`, `items_skipped`, `items_failed`, `retry_count`, `max_retries` (default `3`), `error_summary`, `last_success_at`, `started_at`, `completed_at`.
- **Bounded Retry (`POST /api/v1/merchants/sync-jobs/:jobId/retry`)**: Increments `retry_count` while `retry_count < max_retries`; once retries reach `max_retries` (`3`), returns HTTP `409 RETRY_LIMIT_REACHED` instead of looping endlessly.

---

## 4. Oversell Prevention & Atomic Stock Reservations (`inventory_reservations`)
1. **Cart Pre-Check**: Adding or updating `cart_items` rejects quantities exceeding `inventory.quantity_available` with HTTP `409 INSUFFICIENT_INVENTORY`.
2. **Cart Checkout Atomic Hold (`POST /api/v1/commerce/orders/checkout-cart`)**: Atomically executes `UPDATE inventory SET quantity_available = quantity_available - ?, reserved_quantity = reserved_quantity + ? WHERE product_id = ? AND quantity_available >= ?` per line item inside the checkout boundary, creating 30-minute `inventory_reservations` (`status = 'RESERVED'`) rows. If any item fails stock check, all previously acquired holds are rolled back before returning HTTP `409`.
3. **Payment Settlement & Commit (`POST /api/v1/payments/complete`)**: Queries active `RESERVED` holds for `order_id`, commits them (`status = 'COMMITTED'`, decrements `reserved_quantity`), and decrements any unreserved quantity atomically.
4. **Release on Cancellation or Timeout**: `POST /api/v1/payments/cancel`, `reconcile` (cancelled path), and Worker Cron `runScheduledMaintenance()` release `RESERVED` holds back into `quantity_available` (`status = 'RELEASED'` / `'EXPIRED'`).
