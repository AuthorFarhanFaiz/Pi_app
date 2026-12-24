import { AvailabilityStatus, ConnectorSourceType, ConnectorType, type ProductVariant } from './types.ts';

export interface CanonicalCatalogItem {
  externalProductId: string;
  externalStoreId?: string;
  sku: string;
  title: string;
  description: string;
  categorySlug: string;
  pricePi: string;
  discountBps: number;
  stockQuantity: number;
  isActive: boolean;
  availabilityStatus: AvailabilityStatus;
  sourceType: ConnectorSourceType;
  imageUrl?: string | null;
  deliveryRegions: string[];
  variants: ProductVariant[];
  attributes: Record<string, string>;
}

export interface ConnectorConfigInput {
  connectorType: ConnectorType;
  apiBaseUrl?: string | null;
  apiKey?: string | null;
  apiSecret?: string | null;
  accessToken?: string | null;
  settings?: Record<string, unknown>;
}

export interface ConnectorAuthResult {
  authenticated: boolean;
  connectorType: ConnectorType;
  message: string;
  storeName?: string;
  reachableEndpoint?: string;
}

export interface ConnectorFetchResult {
  items: CanonicalCatalogItem[];
  warnings: string[];
}

export interface ConnectorSyncReport {
  connectorType: ConnectorType;
  lastSyncedAt: string | null;
  status: string;
  error?: string | null;
}

export interface MerchantConnector {
  readonly connectorType: ConnectorType;
  readonly sourceType: ConnectorSourceType;
  authenticate(config: ConnectorConfigInput): Promise<ConnectorAuthResult>;
  importProducts(config: ConnectorConfigInput, payload?: { csvContent?: string; items?: unknown[] }): Promise<ConnectorFetchResult>;
  updateProducts(config: ConnectorConfigInput, payload?: { csvContent?: string; items?: unknown[] }): Promise<ConnectorFetchResult>;
  synchronizeInventory(config: ConnectorConfigInput, payload?: { csvContent?: string; items?: unknown[] }): Promise<ConnectorFetchResult>;
  synchronizePrices(config: ConnectorConfigInput, payload?: { csvContent?: string; items?: unknown[] }): Promise<ConnectorFetchResult>;
  retrieveProduct(config: ConnectorConfigInput, externalProductId: string): Promise<CanonicalCatalogItem | null>;
  handleWebhook(headers: Record<string, string | undefined>, payload: unknown): Promise<{
    eventType: string;
    items: CanonicalCatalogItem[];
    deactivatedExternalIds: string[];
  }>;
  reportSyncStatus(lastSyncedAt: string | null, status: string, lastError?: string | null): ConnectorSyncReport;
}

export function deriveAvailabilityStatus(stockQuantity: number, isActive = true): AvailabilityStatus {
  if (!isActive) return AvailabilityStatus.DISCONTINUED;
  if (stockQuantity <= 0) return AvailabilityStatus.OUT_OF_STOCK;
  if (stockQuantity <= 5) return AvailabilityStatus.LOW_STOCK;
  return AvailabilityStatus.IN_STOCK;
}

export function normalizeSku(rawSku: string | undefined | null, fallbackId: string): string {
  const cleaned = (rawSku || '').trim().toUpperCase().replace(/[^A-Z0-9._-]/g, '-').slice(0, 64);
  if (cleaned.length >= 2) return cleaned;
  const fallbackClean = fallbackId.trim().toUpperCase().replace(/[^A-Z0-9._-]/g, '-').slice(0, 48);
  return `SKU-${fallbackClean || 'ITEM'}`;
}

export function sanitizeHttpsImageUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return trimmed.slice(0, 500);
    }
  } catch {
    return null;
  }
  return null;
}

export function isAllowedConnectorTargetUrl(rawUrl: string, allowLocalhost = false): { valid: boolean; reason?: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { valid: false, reason: 'Invalid connector URL syntax.' };
  }
  if (parsed.username || parsed.password) {
    return { valid: false, reason: 'Connector URLs must not contain embedded credentials.' };
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const isLocal = hostname === 'localhost' || hostname === '127.0.0.1';
  if (parsed.protocol !== 'https:' && !(allowLocalhost && isLocal && parsed.protocol === 'http:')) {
    return { valid: false, reason: 'Connector API endpoints must use HTTPS.' };
  }
  if (isLocal && !allowLocalhost) {
    return { valid: false, reason: 'Loopback connector targets are disabled in production.' };
  }
  if (
    hostname === '::1' ||
    hostname === '0.0.0.0' ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.localhost') ||
    hostname === 'metadata.google.internal' ||
    hostname === 'metadata' ||
    /^10\./.test(hostname) ||
    /^127\./.test(hostname) ||
    /^192\.168\./.test(hostname) ||
    /^169\.254\./.test(hostname) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(hostname)
  ) {
    if (!(allowLocalhost && isLocal)) {
      return { valid: false, reason: 'Internal, metadata, and private IP targets are blocked.' };
    }
  }
  return { valid: true };
}

/**
 * RFC-4180 compliant CSV parser supporting quoted fields, escaped quotes, and CRLF/LF.
 */
export function parseCsvRows(csvText: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  const input = csvText.replace(/^\uFEFF/, '');

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell.trim());
      cell = '';
    } else if (ch === '\r') {
      if (input[i + 1] === '\n') i += 1;
      row.push(cell.trim());
      if (row.some((v) => v !== '')) rows.push(row);
      row = [];
      cell = '';
    } else if (ch === '\n') {
      row.push(cell.trim());
      if (row.some((v) => v !== '')) rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }

  row.push(cell.trim());
  if (row.some((v) => v !== '')) rows.push(row);
  return rows;
}

export function parseCsvCatalogItems(csvText: string, sourceType: ConnectorSourceType = ConnectorSourceType.CSV): ConnectorFetchResult {
  const rows = parseCsvRows(csvText);
  if (rows.length < 2) {
    throw new Error('CSV must include a header row and at least one product row.');
  }
  const headers = rows[0].map((h) => h.toLowerCase().replace(/[^a-z0-9_]/g, '_'));
  const warnings: string[] = [];
  const items: CanonicalCatalogItem[] = [];

  const colIdx = (aliases: string[]): number => {
    for (const a of aliases) {
      const idx = headers.indexOf(a);
      if (idx !== -1) return idx;
    }
    return -1;
  };

  const idxTitle = colIdx(['title', 'name', 'product_title', 'product_name']);
  const idxSku = colIdx(['sku', 'product_sku', 'code']);
  const idxPrice = colIdx(['price_pi', 'price', 'amount_pi', 'unit_price']);
  const idxStock = colIdx(['stock', 'quantity', 'stock_quantity', 'inventory']);
  const idxDesc = colIdx(['description', 'summary', 'details']);
  const idxCat = colIdx(['category', 'category_slug']);
  const idxDiscount = colIdx(['discount_bps', 'discount']);
  const idxImage = colIdx(['image_url', 'image', 'photo_url']);
  const idxActive = colIdx(['is_active', 'active', 'status']);
  const idxRegions = colIdx(['delivery_regions', 'regions']);
  const idxExtId = colIdx(['external_product_id', 'external_id', 'id']);
  const idxVariants = colIdx(['variants', 'variants_json']);
  const idxAttributes = colIdx(['attributes', 'attributes_json']);

  if (idxTitle === -1 || idxPrice === -1) {
    throw new Error('CSV header must include at least "title" and "price_pi" (or "price") columns.');
  }

  for (let r = 1; r < rows.length; r++) {
    const line = rows[r];
    const rowNum = r + 1;
    const rawTitle = (line[idxTitle] || '').trim();
    const rawPrice = (line[idxPrice] || '').trim();
    if (!rawTitle || rawTitle.length < 3) {
      warnings.push(`Row ${rowNum}: skipped due to missing/short title.`);
      continue;
    }
    const numPrice = Number(rawPrice);
    if (!Number.isFinite(numPrice) || numPrice <= 0) {
      warnings.push(`Row ${rowNum} (${rawTitle}): invalid positive Pi price "${rawPrice}".`);
      continue;
    }

    const rawExtId = idxExtId !== -1 ? (line[idxExtId] || '').trim() : '';
    const sku = normalizeSku(idxSku !== -1 ? line[idxSku] : '', rawExtId || `${rawTitle.slice(0, 12)}-${r}`);
    const stockRaw = idxStock !== -1 ? Number(line[idxStock] ?? '10') : 10;
    const stockQuantity = Number.isFinite(stockRaw) && stockRaw >= 0 ? Math.floor(stockRaw) : 0;
    const activeToken = idxActive !== -1 ? (line[idxActive] || '1').trim().toLowerCase() : '1';
    const isActive = !['0', 'false', 'inactive', 'discontinued', 'draft'].includes(activeToken);
    const discountRaw = idxDiscount !== -1 ? Number(line[idxDiscount] || '0') : 0;
    const discountBps = Number.isFinite(discountRaw) ? Math.max(0, Math.min(9000, Math.floor(discountRaw))) : 0;
    const rawDesc = idxDesc !== -1 && line[idxDesc] ? line[idxDesc].trim() : `${rawTitle} — imported via structured catalog feed.`;
    const description = rawDesc.length >= 10 ? rawDesc.slice(0, 2000) : `${rawDesc} (Verified Merchant Listing)`.slice(0, 2000);
    const categorySlug = (idxCat !== -1 && line[idxCat] ? line[idxCat].trim().toLowerCase() : 'digital-goods') || 'digital-goods';
    const regions =
      idxRegions !== -1 && line[idxRegions]
        ? line[idxRegions]
            .split(/[|;]/)
            .map((s) => s.trim().toUpperCase())
            .filter(Boolean)
        : ['GLOBAL'];

    let variants: ProductVariant[] = [];
    if (idxVariants !== -1 && line[idxVariants]) {
      try {
        const parsed = JSON.parse(line[idxVariants]);
        if (Array.isArray(parsed)) variants = parsed as ProductVariant[];
      } catch {
        warnings.push(`Row ${rowNum} (${sku}): ignored malformed variants JSON.`);
      }
    }

    let attributes: Record<string, string> = {};
    if (idxAttributes !== -1 && line[idxAttributes]) {
      try {
        const parsed = JSON.parse(line[idxAttributes]);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          attributes = parsed as Record<string, string>;
        }
      } catch {
        warnings.push(`Row ${rowNum} (${sku}): ignored malformed attributes JSON.`);
      }
    }

    items.push({
      externalProductId: rawExtId || sku,
      sku,
      title: rawTitle.slice(0, 140),
      description,
      categorySlug,
      pricePi: numPrice.toFixed(7).replace(/\.?0+$/, ''),
      discountBps,
      stockQuantity,
      isActive,
      availabilityStatus: deriveAvailabilityStatus(stockQuantity, isActive),
      sourceType,
      imageUrl: idxImage !== -1 ? sanitizeHttpsImageUrl(line[idxImage]) : null,
      deliveryRegions: regions.length > 0 ? regions : ['GLOBAL'],
      variants,
      attributes,
    });
  }

  return { items, warnings };
}

export function normalizeGenericProductRecord(
  raw: Record<string, unknown>,
  sourceType: ConnectorSourceType,
  index = 0
): CanonicalCatalogItem | null {
  const title = typeof raw.title === 'string'
    ? raw.title.trim()
    : typeof raw.name === 'string'
      ? raw.name.trim()
      : '';
  if (title.length < 3) return null;

  const rawPrice = raw.pricePi ?? raw.price_pi ?? raw.price ?? raw.regular_price;
  const parsedPrice = Number(rawPrice);
  if (!Number.isFinite(parsedPrice) || parsedPrice <= 0) return null;

  const extId = String(raw.externalProductId ?? raw.external_product_id ?? raw.id ?? '').trim();
  const sku = normalizeSku(typeof raw.sku === 'string' ? raw.sku : undefined, extId || `${title.slice(0, 10)}-${index}`);
  const stockNum = Number(raw.stockQuantity ?? raw.stock_quantity ?? raw.stock ?? 10);
  const stockQuantity = Number.isFinite(stockNum) && stockNum >= 0 ? Math.floor(stockNum) : 0;
  const isActive =
    raw.isActive !== undefined
      ? Boolean(raw.isActive)
      : raw.status !== undefined
        ? !['draft', 'archived', 'discontinued', 'inactive'].includes(String(raw.status).toLowerCase())
        : true;
  const rawDesc = String(raw.description ?? raw.short_description ?? `${title} — synchronized catalog item`).replace(/<[^>]+>/g, ' ').trim();
  const description = rawDesc.length >= 10 ? rawDesc.slice(0, 2000) : `${rawDesc} (Verified Merchant Listing)`.slice(0, 2000);

  return {
    externalProductId: extId || sku,
    sku,
    title: title.slice(0, 140),
    description,
    categorySlug: String(raw.categorySlug ?? raw.category ?? 'digital-goods').trim().toLowerCase() || 'digital-goods',
    pricePi: parsedPrice.toFixed(7).replace(/\.?0+$/, ''),
    discountBps: Math.max(0, Math.min(9000, Math.floor(Number(raw.discountBps ?? 0) || 0))),
    stockQuantity,
    isActive,
    availabilityStatus: deriveAvailabilityStatus(stockQuantity, isActive),
    sourceType,
    imageUrl: sanitizeHttpsImageUrl(raw.imageUrl ?? raw.image_url),
    deliveryRegions: Array.isArray(raw.deliveryRegions)
      ? raw.deliveryRegions.map((v) => String(v).trim().toUpperCase()).filter(Boolean)
      : ['GLOBAL'],
    variants: Array.isArray(raw.variants) ? (raw.variants as ProductVariant[]) : [],
    attributes:
      raw.attributes && typeof raw.attributes === 'object' && !Array.isArray(raw.attributes)
        ? (raw.attributes as Record<string, string>)
        : {},
  };
}

class WooCommerceConnector implements MerchantConnector {
  readonly connectorType = ConnectorType.WOOCOMMERCE;
  readonly sourceType = ConnectorSourceType.WOOCOMMERCE;

  private buildAuthHeaders(config: ConnectorConfigInput): Record<string, string> {
    if (!config.apiKey || !config.apiSecret) {
      throw new Error('WooCommerce REST consumer key and consumer secret are required.');
    }
    const token = btoa(`${config.apiKey}:${config.apiSecret}`);
    return {
      Authorization: `Basic ${token}`,
      Accept: 'application/json',
    };
  }

  async authenticate(config: ConnectorConfigInput): Promise<ConnectorAuthResult> {
    if (!config.apiBaseUrl) {
      return { authenticated: false, connectorType: this.connectorType, message: 'Store API base URL is required.' };
    }
    const base = config.apiBaseUrl.replace(/\/+$/, '');
    const endpoint = `${base}/wp-json/wc/v3/system_status`;
    const res = await fetch(endpoint, { headers: this.buildAuthHeaders(config) });
    if (!res.ok) {
      return {
        authenticated: false,
        connectorType: this.connectorType,
        message: `WooCommerce REST API responded with HTTP ${res.status}. Verify consumer key/secret read permissions.`,
        reachableEndpoint: endpoint,
      };
    }
    return {
      authenticated: true,
      connectorType: this.connectorType,
      message: 'Authenticated with WooCommerce REST API v3.',
      reachableEndpoint: endpoint,
    };
  }

  private mapWooProduct(raw: Record<string, unknown>, idx: number): CanonicalCatalogItem | null {
    const baseItem = normalizeGenericProductRecord(
      {
        ...raw,
        price: raw.price ?? raw.regular_price,
        stock: raw.stock_quantity ?? (raw.stock_status === 'instock' ? 25 : 0),
        image_url: Array.isArray(raw.images) && raw.images[0] ? (raw.images[0] as Record<string, unknown>).src : undefined,
        category: Array.isArray(raw.categories) && raw.categories[0] ? (raw.categories[0] as Record<string, unknown>).slug : 'digital-goods',
        attributes: Array.isArray(raw.attributes)
          ? Object.fromEntries(
              (raw.attributes as Array<Record<string, unknown>>).map((a) => [
                String(a.name || 'attr'),
                Array.isArray(a.options) ? a.options.join(', ') : String(a.option || ''),
              ])
            )
          : {},
      },
      this.sourceType,
      idx
    );
    return baseItem;
  }

  async importProducts(config: ConnectorConfigInput, payload?: { items?: unknown[] }): Promise<ConnectorFetchResult> {
    if (Array.isArray(payload?.items) && payload.items.length > 0) {
      const items = payload.items
        .map((r, i) => (r && typeof r === 'object' ? this.mapWooProduct(r as Record<string, unknown>, i) : null))
        .filter((x): x is CanonicalCatalogItem => x !== null);
      return { items, warnings: [] };
    }
    if (!config.apiBaseUrl) {
      throw new Error('WooCommerce store base URL is required to pull remote catalog.');
    }
    const base = config.apiBaseUrl.replace(/\/+$/, '');
    const endpoint = `${base}/wp-json/wc/v3/products?per_page=100`;
    const res = await fetch(endpoint, { headers: this.buildAuthHeaders(config) });
    if (!res.ok) {
      throw new Error(`WooCommerce products sync failed with HTTP ${res.status}.`);
    }
    const list = (await res.json()) as unknown;
    if (!Array.isArray(list)) {
      throw new Error('Unexpected response format from WooCommerce products API.');
    }
    const items: CanonicalCatalogItem[] = [];
    const warnings: string[] = [];
    list.forEach((raw, idx) => {
      if (!raw || typeof raw !== 'object') return;
      const mapped = this.mapWooProduct(raw as Record<string, unknown>, idx);
      if (mapped) items.push(mapped);
      else warnings.push(`Skipped WooCommerce product index ${idx}: invalid price or title.`);
    });
    return { items, warnings };
  }

  async updateProducts(config: ConnectorConfigInput, payload?: { items?: unknown[] }): Promise<ConnectorFetchResult> {
    return this.importProducts(config, payload);
  }
  async synchronizeInventory(config: ConnectorConfigInput, payload?: { items?: unknown[] }): Promise<ConnectorFetchResult> {
    return this.importProducts(config, payload);
  }
  async synchronizePrices(config: ConnectorConfigInput, payload?: { items?: unknown[] }): Promise<ConnectorFetchResult> {
    return this.importProducts(config, payload);
  }
  async retrieveProduct(config: ConnectorConfigInput, externalProductId: string): Promise<CanonicalCatalogItem | null> {
    if (!config.apiBaseUrl) return null;
    const base = config.apiBaseUrl.replace(/\/+$/, '');
    const res = await fetch(`${base}/wp-json/wc/v3/products/${encodeURIComponent(externalProductId)}`, {
      headers: this.buildAuthHeaders(config),
    });
    if (!res.ok) return null;
    const raw = (await res.json()) as Record<string, unknown>;
    return this.mapWooProduct(raw, 0);
  }
  async handleWebhook(_headers: Record<string, string | undefined>, payload: unknown) {
    const obj = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
    const status = String(obj.status || '').toLowerCase();
    const mapped = this.mapWooProduct(obj, 0);
    if (status === 'trash' || obj.deleted === true) {
      return {
        eventType: 'product.deleted',
        items: [],
        deactivatedExternalIds: obj.id ? [String(obj.id)] : [],
      };
    }
    return {
      eventType: 'product.updated',
      items: mapped ? [mapped] : [],
      deactivatedExternalIds: [],
    };
  }
  reportSyncStatus(lastSyncedAt: string | null, status: string, lastError?: string | null): ConnectorSyncReport {
    return { connectorType: this.connectorType, lastSyncedAt, status, error: lastError };
  }
}

class ShopifyConnector implements MerchantConnector {
  readonly connectorType = ConnectorType.SHOPIFY;
  readonly sourceType = ConnectorSourceType.SHOPIFY;

  private buildHeaders(config: ConnectorConfigInput): Record<string, string> {
    const token = config.accessToken || config.apiSecret || config.apiKey;
    if (!token) {
      throw new Error('Shopify Admin API access token is required.');
    }
    return {
      'X-Shopify-Access-Token': token,
      Accept: 'application/json',
    };
  }

  async authenticate(config: ConnectorConfigInput): Promise<ConnectorAuthResult> {
    if (!config.apiBaseUrl) {
      return { authenticated: false, connectorType: this.connectorType, message: 'Shopify store domain URL is required.' };
    }
    const base = config.apiBaseUrl.replace(/\/+$/, '');
    const endpoint = `${base}/admin/api/2025-01/shop.json`;
    const res = await fetch(endpoint, { headers: this.buildHeaders(config) });
    if (!res.ok) {
      return {
        authenticated: false,
        connectorType: this.connectorType,
        message: `Shopify Admin API responded with HTTP ${res.status}.`,
        reachableEndpoint: endpoint,
      };
    }
    const data = (await res.json()) as { shop?: { name?: string } };
    return {
      authenticated: true,
      connectorType: this.connectorType,
      message: 'Authenticated with Shopify Admin REST API.',
      storeName: data.shop?.name,
      reachableEndpoint: endpoint,
    };
  }

  private mapShopifyProduct(raw: Record<string, unknown>, idx: number): CanonicalCatalogItem | null {
    const variantsRaw = Array.isArray(raw.variants) ? (raw.variants as Array<Record<string, unknown>>) : [];
    const primaryVariant = variantsRaw[0] || {};
    const totalStock = variantsRaw.reduce(
      (sum, v) => sum + Math.max(0, Number(v.inventory_quantity ?? 0) || 0),
      0
    );
    const mappedVariants: ProductVariant[] = variantsRaw.map((v, vIdx) => ({
      sku: normalizeSku(typeof v.sku === 'string' ? v.sku : undefined, `${String(raw.id || idx)}-V${vIdx}`),
      label: String(v.title || `Option ${vIdx + 1}`),
      pricePi: v.price ? String(v.price) : undefined,
      stock: Math.max(0, Number(v.inventory_quantity ?? 0) || 0),
    }));

    return normalizeGenericProductRecord(
      {
        id: raw.id,
        title: raw.title,
        description: raw.body_html ?? raw.description,
        sku: primaryVariant.sku,
        price: primaryVariant.price ?? raw.price,
        stock: variantsRaw.length > 0 ? totalStock : raw.stock ?? 10,
        status: raw.status,
        image_url: (raw.image as Record<string, unknown> | undefined)?.src,
        variants: mappedVariants,
      },
      this.sourceType,
      idx
    );
  }

  async importProducts(config: ConnectorConfigInput, payload?: { items?: unknown[] }): Promise<ConnectorFetchResult> {
    if (Array.isArray(payload?.items) && payload.items.length > 0) {
      const items = payload.items
        .map((r, i) => (r && typeof r === 'object' ? this.mapShopifyProduct(r as Record<string, unknown>, i) : null))
        .filter((x): x is CanonicalCatalogItem => x !== null);
      return { items, warnings: [] };
    }
    if (!config.apiBaseUrl) {
      throw new Error('Shopify store URL is required to pull catalog.');
    }
    const base = config.apiBaseUrl.replace(/\/+$/, '');
    const res = await fetch(`${base}/admin/api/2025-01/products.json?limit=100`, {
      headers: this.buildHeaders(config),
    });
    if (!res.ok) {
      throw new Error(`Shopify products API failed with HTTP ${res.status}.`);
    }
    const json = (await res.json()) as { products?: unknown[] };
    const list = Array.isArray(json.products) ? json.products : [];
    const items: CanonicalCatalogItem[] = [];
    const warnings: string[] = [];
    list.forEach((raw, idx) => {
      if (!raw || typeof raw !== 'object') return;
      const mapped = this.mapShopifyProduct(raw as Record<string, unknown>, idx);
      if (mapped) items.push(mapped);
      else warnings.push(`Skipped Shopify product index ${idx}: invalid price or title.`);
    });
    return { items, warnings };
  }

  async updateProducts(config: ConnectorConfigInput, payload?: { items?: unknown[] }): Promise<ConnectorFetchResult> {
    return this.importProducts(config, payload);
  }
  async synchronizeInventory(config: ConnectorConfigInput, payload?: { items?: unknown[] }): Promise<ConnectorFetchResult> {
    return this.importProducts(config, payload);
  }
  async synchronizePrices(config: ConnectorConfigInput, payload?: { items?: unknown[] }): Promise<ConnectorFetchResult> {
    return this.importProducts(config, payload);
  }
  async retrieveProduct(config: ConnectorConfigInput, externalProductId: string): Promise<CanonicalCatalogItem | null> {
    if (!config.apiBaseUrl) return null;
    const base = config.apiBaseUrl.replace(/\/+$/, '');
    const res = await fetch(`${base}/admin/api/2025-01/products/${encodeURIComponent(externalProductId)}.json`, {
      headers: this.buildHeaders(config),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { product?: Record<string, unknown> };
    return json.product ? this.mapShopifyProduct(json.product, 0) : null;
  }
  async handleWebhook(headers: Record<string, string | undefined>, payload: unknown) {
    const topic = (headers['x-shopify-topic'] || '').toLowerCase();
    const obj = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
    if (topic === 'products/delete') {
      return {
        eventType: 'product.deleted',
        items: [],
        deactivatedExternalIds: obj.id ? [String(obj.id)] : [],
      };
    }
    const mapped = this.mapShopifyProduct(obj, 0);
    return {
      eventType: topic || 'products/update',
      items: mapped ? [mapped] : [],
      deactivatedExternalIds: [],
    };
  }
  reportSyncStatus(lastSyncedAt: string | null, status: string, lastError?: string | null): ConnectorSyncReport {
    return { connectorType: this.connectorType, lastSyncedAt, status, error: lastError };
  }
}

class CustomApiOrFeedConnector implements MerchantConnector {
  readonly connectorType: ConnectorType;
  readonly sourceType: ConnectorSourceType;

  constructor(type: ConnectorType = ConnectorType.CUSTOM_API) {
    this.connectorType = type;
    this.sourceType = type === ConnectorType.CSV_FEED ? ConnectorSourceType.CSV : ConnectorSourceType.API;
  }

  async authenticate(config: ConnectorConfigInput): Promise<ConnectorAuthResult> {
    if (this.connectorType === ConnectorType.MANUAL) {
      return { authenticated: true, connectorType: this.connectorType, message: 'Manual catalog mode active.' };
    }
    if (!config.apiBaseUrl) {
      return { authenticated: false, connectorType: this.connectorType, message: 'Feed/API URL is required.' };
    }
    const headers: Record<string, string> = { Accept: 'application/json, text/csv' };
    if (config.apiKey) headers['X-API-Key'] = config.apiKey;
    if (config.accessToken) headers.Authorization = `Bearer ${config.accessToken}`;
    const res = await fetch(config.apiBaseUrl, { method: 'GET', headers });
    return {
      authenticated: res.ok,
      connectorType: this.connectorType,
      message: res.ok ? `Endpoint reachable (HTTP ${res.status}).` : `Endpoint returned HTTP ${res.status}.`,
      reachableEndpoint: config.apiBaseUrl,
    };
  }

  async importProducts(config: ConnectorConfigInput, payload?: { csvContent?: string; items?: unknown[] }): Promise<ConnectorFetchResult> {
    if (payload?.csvContent) {
      return parseCsvCatalogItems(payload.csvContent, ConnectorSourceType.CSV);
    }
    if (Array.isArray(payload?.items)) {
      const items: CanonicalCatalogItem[] = [];
      const warnings: string[] = [];
      payload.items.forEach((raw, idx) => {
        if (!raw || typeof raw !== 'object') return;
        const mapped = normalizeGenericProductRecord(raw as Record<string, unknown>, this.sourceType, idx);
        if (mapped) items.push(mapped);
        else warnings.push(`Skipped item #${idx + 1}: invalid title or positive Pi price.`);
      });
      return { items, warnings };
    }
    if (!config.apiBaseUrl) {
      throw new Error('Provide CSV content, structured items, or an authorized API/CSV feed URL.');
    }
    const headers: Record<string, string> = { Accept: 'application/json, text/csv' };
    if (config.apiKey) headers['X-API-Key'] = config.apiKey;
    if (config.accessToken) headers.Authorization = `Bearer ${config.accessToken}`;
    const res = await fetch(config.apiBaseUrl, { headers });
    if (!res.ok) {
      throw new Error(`Feed/API endpoint responded with HTTP ${res.status}.`);
    }
    const contentType = res.headers.get('content-type') || '';
    const text = await res.text();
    if (contentType.includes('csv') || this.connectorType === ConnectorType.CSV_FEED || !text.trim().startsWith('{') && !text.trim().startsWith('[')) {
      return parseCsvCatalogItems(text, ConnectorSourceType.CSV);
    }
    const parsed = JSON.parse(text) as unknown;
    const arr = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { items?: unknown[]; products?: unknown[] }).items ?? (parsed as { products?: unknown[] }).products)
        ? ((parsed as { items?: unknown[]; products?: unknown[] }).items ?? (parsed as { products?: unknown[] }).products)!
        : [];
    const items: CanonicalCatalogItem[] = [];
    const warnings: string[] = [];
    arr.forEach((raw, idx) => {
      if (!raw || typeof raw !== 'object') return;
      const mapped = normalizeGenericProductRecord(raw as Record<string, unknown>, this.sourceType, idx);
      if (mapped) items.push(mapped);
      else warnings.push(`Skipped remote feed item #${idx + 1}.`);
    });
    return { items, warnings };
  }

  async updateProducts(config: ConnectorConfigInput, payload?: { csvContent?: string; items?: unknown[] }): Promise<ConnectorFetchResult> {
    return this.importProducts(config, payload);
  }
  async synchronizeInventory(config: ConnectorConfigInput, payload?: { csvContent?: string; items?: unknown[] }): Promise<ConnectorFetchResult> {
    return this.importProducts(config, payload);
  }
  async synchronizePrices(config: ConnectorConfigInput, payload?: { csvContent?: string; items?: unknown[] }): Promise<ConnectorFetchResult> {
    return this.importProducts(config, payload);
  }
  async retrieveProduct(): Promise<CanonicalCatalogItem | null> {
    return null;
  }
  async handleWebhook(_headers: Record<string, string | undefined>, payload: unknown) {
    const obj = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
    const itemsInput = Array.isArray(obj.items) ? obj.items : [obj];
    const items = itemsInput
      .map((r, i) => (r && typeof r === 'object' ? normalizeGenericProductRecord(r as Record<string, unknown>, this.sourceType, i) : null))
      .filter((x): x is CanonicalCatalogItem => x !== null);
    const deactivatedExternalIds = Array.isArray(obj.deactivatedExternalIds)
      ? obj.deactivatedExternalIds.map(String)
      : [];
    return { eventType: String(obj.eventType || 'catalog.sync'), items, deactivatedExternalIds };
  }
  reportSyncStatus(lastSyncedAt: string | null, status: string, lastError?: string | null): ConnectorSyncReport {
    return { connectorType: this.connectorType, lastSyncedAt, status, error: lastError };
  }
}

export function createMerchantConnector(type: ConnectorType | string): MerchantConnector {
  const upper = String(type).toUpperCase();
  if (upper === ConnectorType.WOOCOMMERCE) return new WooCommerceConnector();
  if (upper === ConnectorType.SHOPIFY) return new ShopifyConnector();
  if (upper === ConnectorType.CSV_FEED) return new CustomApiOrFeedConnector(ConnectorType.CSV_FEED);
  if (upper === ConnectorType.MANUAL) return new CustomApiOrFeedConnector(ConnectorType.MANUAL);
  return new CustomApiOrFeedConnector(ConnectorType.CUSTOM_API);
}
