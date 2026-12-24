# Merchant Integration Architecture — TRADE CONNECT PI

## 1. Unified `MerchantConnector` Abstraction (`packages/shared/src/merchant-connector.ts`)
To connect external merchant stores without rewriting platform checkout or inventory code, every storefront adapter implements the common `MerchantConnector` contract:

```ts
export interface MerchantConnector {
  readonly connectorType: ConnectorType;
  authenticate(config: ConnectorConfig): Promise<ConnectorAuthResult>;
  importProducts(config: ConnectorConfig): Promise<NormalizedCatalogItem[]>;
  updateProducts(config: ConnectorConfig, items: NormalizedCatalogItem[]): Promise<NormalizedCatalogItem[]>;
  synchronizeInventory(config: ConnectorConfig, externalIds?: string[]): Promise<InventoryDeltaItem[]>;
  synchronizePrices(config: ConnectorConfig, externalIds?: string[]): Promise<PriceDeltaItem[]>;
  retrieveProduct(config: ConnectorConfig, externalOrSkuId: string): Promise<NormalizedCatalogItem | null>;
  handleWebhook(payload: unknown): Promise<NormalizedCatalogItem[]>;
  reportSyncStatus(summary: ConnectorSyncSummary): ConnectorSyncSummary;
}
```

### Implemented Connectors
- **`WooCommerceConnector`**: Authenticates via WooCommerce REST API v3 (`/wp-json/wc/v3/system_status`, `/wp-json/wc/v3/products`) using consumer key/secret or Basic auth; normalizes prices, stock quantities, categories, variants, attributes, and HTTPS image URLs; parses WooCommerce product webhook payloads.
- **`ShopifyConnector`**: Authenticates via Shopify Admin API (`/admin/api/2024-10/shop.json`, `/products.json`) using `X-Shopify-Access-Token`; flattens Shopify variants, SKUs, and inventory quantities into unified `NormalizedCatalogItem` entries.
- **`CustomApiOrFeedConnector`**: Supports generic merchant JSON REST APIs/feeds (Bearer token auth) and structured array webhook/sync payloads (`{ items: [...] }`).
- **CSV / Feed Importer (`parseCsvCatalogItems`)**: Parses merchant CSV uploads (`sku,title,price_pi,stock,category,description,variants,attributes,image_url,status`) with dry-run validation and `UPDATE`/`SKIP` duplicate SKU conflict rules.
- **Manual Merchant Entry & WordPress Gateway Plugin**: Direct Merchant Studio catalog management (`POST/PATCH /api/v1/merchants/products`) and standalone `integrations/woocommerce/` gateway plugin (`v1.0.1`) + JS/PHP SDKs (`integrations/sdk/`).

---

## 2. Store Connector Storage & Security (`merchant_store_connectors`)
- Remote credentials (`apiKey`, `apiSecret`, `accessToken`) and per-store inbound webhook signing secrets are encrypted at rest via AES-256-GCM (`CREDENTIAL_ENCRYPTION_KEY`) in `merchant_store_connectors`.
- Outbound HTTP requests enforce SSRF protection (`isAllowedConnectorTargetUrl()`), rejecting private IPs, loopback/link-local addresses, internal hostnames, embedded URL credentials, and non-HTTPS production origins.
- API routes (`apps/worker/src/routes/merchants.ts` & `apps/api/src/routes/merchants.ts`):
  - `GET /api/v1/merchants/stores/:id/connector`
  - `PUT /api/v1/merchants/stores/:id/connector` (returns one-time `webhookSecret` on setup/rotation)
  - `POST /api/v1/merchants/stores/:id/authenticate` (tests live remote API handshake)
  - `POST /api/v1/merchants/stores/:id/import-csv` (supports `dryRun: true|false` and `conflictMode: 'UPDATE'|'SKIP'`)
  - `POST /api/v1/merchants/stores/:id/sync` (`FULL_IMPORT`, `INVENTORY_SYNC`, `PRICE_SYNC` from live connector or signed item payload)
  - `POST /api/v1/merchants/stores/:id/connector-webhook` (unauthenticated pre-auth endpoint guarded by HMAC `X-PTC-Timestamp` + `X-PTC-Signature`)
  - `GET /api/v1/merchants/sync-jobs` & `POST /api/v1/merchants/sync-jobs/:jobId/retry`

---

## 3. Honest External Store Boundaries
- Private merchant stores are never scraped or accessed without explicit merchant API authorization.
- In automated test suites and local development, connector payloads and CSV/webhook flows run cleanly without live external store network calls; connecting a real external Shopify or WooCommerce store in Testnet/Mainnet requires the merchant's own store HTTPS URL and valid API credentials.
