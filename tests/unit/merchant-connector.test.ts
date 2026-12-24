import { describe, expect, it } from 'vitest';
import {
  createMerchantConnector,
  deriveAvailabilityStatus,
  isAllowedConnectorTargetUrl,
  normalizeGenericProductRecord,
  normalizeSku,
  parseCsvCatalogItems,
  parseCsvRows,
  sanitizeHttpsImageUrl,
} from '../../packages/shared/src/merchant-connector.ts';
import { AvailabilityStatus, ConnectorSourceType, ConnectorType } from '../../packages/shared/src/types.ts';

describe('Modular Merchant Connectors & Catalog Parsers', () => {
  it('derives availability status, normalizes SKUs, and sanitizes image & SSRF target URLs', () => {
    expect(deriveAvailabilityStatus(0, true)).toBe(AvailabilityStatus.OUT_OF_STOCK);
    expect(deriveAvailabilityStatus(3, true)).toBe(AvailabilityStatus.LOW_STOCK);
    expect(deriveAvailabilityStatus(25, true)).toBe(AvailabilityStatus.IN_STOCK);
    expect(deriveAvailabilityStatus(25, false)).toBe(AvailabilityStatus.DISCONTINUED);

    expect(normalizeSku('  wc item #12 ', 'fb1')).toBe('WC-ITEM--12');
    expect(normalizeSku('', 'prod_99')).toBe('SKU-PROD_99');

    expect(sanitizeHttpsImageUrl('https://cdn.merchant.example/p1.png')).toBe('https://cdn.merchant.example/p1.png');
    expect(sanitizeHttpsImageUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizeHttpsImageUrl('data:text/html,<script>')).toBeNull();

    // SSRF protection blocks internal, metadata, and private IP addresses
    expect(isAllowedConnectorTargetUrl('https://shop.merchant.com').valid).toBe(true);
    expect(isAllowedConnectorTargetUrl('http://169.254.169.254/latest/meta-data').valid).toBe(false);
    expect(isAllowedConnectorTargetUrl('https://10.0.0.5/api').valid).toBe(false);
    expect(isAllowedConnectorTargetUrl('https://192.168.1.10/api').valid).toBe(false);
    expect(isAllowedConnectorTargetUrl('http://127.0.0.1:8080/api', false).valid).toBe(false);
    expect(isAllowedConnectorTargetUrl('http://127.0.0.1:8080/api', true).valid).toBe(true);
    expect(isAllowedConnectorTargetUrl('https://user:pass@shop.merchant.com').valid).toBe(false);
  });

  it('parses RFC-4180 CSV catalogs with quoted commas, variants, attributes, and row warnings', () => {
    const csv = [
      'sku,title,price_pi,stock,category,description,variants,attributes,image_url,is_active',
      'SKU-HDR-1,"Pro Studio Headphones, Black",18.5,12,hardware,"Reference monitor headphones, closed back","[{""sku"":""SKU-HDR-1-XL"",""label"":""Balanced Cable"",""stock"":4}]","{""color"":""Matte Black""}",https://cdn.example.com/hp.png,1',
      'SKU-BAD-PRICE,"Invalid Freebie",0,5,digital-goods,"Invalid zero price row",,,,1',
      'SKU-OOS-2,"Mechanical Keycaps Set",4.25,0,hardware,"PBT double-shot keycap kit",,,http://cdn.example.com/kc.png,1',
    ].join('\n');

    const parsedRows = parseCsvRows(csv);
    expect(parsedRows.length).toBe(4);

    const catalog = parseCsvCatalogItems(csv, ConnectorSourceType.CSV);
    expect(catalog.items.length).toBe(2);
    expect(catalog.warnings.length).toBe(1);
    expect(catalog.warnings[0]).toContain('invalid positive Pi price');

    expect(catalog.items[0].sku).toBe('SKU-HDR-1');
    expect(catalog.items[0].title).toBe('Pro Studio Headphones, Black');
    expect(catalog.items[0].pricePi).toBe('18.5');
    expect(catalog.items[0].availabilityStatus).toBe(AvailabilityStatus.IN_STOCK);
    expect(catalog.items[0].variants[0]?.label).toBe('Balanced Cable');
    expect(catalog.items[0].attributes.color).toBe('Matte Black');

    expect(catalog.items[1].sku).toBe('SKU-OOS-2');
    expect(catalog.items[1].availabilityStatus).toBe(AvailabilityStatus.OUT_OF_STOCK);
  });

  it('normalizes WooCommerce, Shopify, and Custom API payloads through the common MerchantConnector interface', async () => {
    const woo = createMerchantConnector(ConnectorType.WOOCOMMERCE);
    const wooRes = await woo.importProducts(
      { connectorType: ConnectorType.WOOCOMMERCE },
      {
        items: [
          {
            id: 501,
            name: 'Woo Pi Hardware Dock',
            sku: 'WOO-DOCK-1',
            regular_price: '24.75',
            stock_quantity: 4,
            categories: [{ slug: 'hardware' }],
            images: [{ src: 'https://woo.example.com/dock.jpg' }],
            attributes: [{ name: 'Interface', options: ['USB-C', 'Thunderbolt'] }],
          },
        ],
      }
    );
    expect(wooRes.items.length).toBe(1);
    expect(wooRes.items[0].sourceType).toBe(ConnectorSourceType.WOOCOMMERCE);
    expect(wooRes.items[0].availabilityStatus).toBe(AvailabilityStatus.LOW_STOCK);
    expect(wooRes.items[0].attributes.Interface).toBe('USB-C, Thunderbolt');

    const shopify = createMerchantConnector(ConnectorType.SHOPIFY);
    const shopRes = await shopify.importProducts(
      { connectorType: ConnectorType.SHOPIFY },
      {
        items: [
          {
            id: 9901,
            title: 'Shopify Ledger Sleeve',
            body_html: '<p>Protective leather sleeve for cold wallets</p>',
            status: 'active',
            image: { src: 'https://cdn.shopify.com/sleeve.jpg' },
            variants: [
              { sku: 'SHP-SLV-BLK', title: 'Obsidian', price: '9.50', inventory_quantity: 7 },
              { sku: 'SHP-SLV-TAN', title: 'Cognac', price: '10.00', inventory_quantity: 3 },
            ],
          },
        ],
      }
    );
    expect(shopRes.items.length).toBe(1);
    expect(shopRes.items[0].sourceType).toBe(ConnectorSourceType.SHOPIFY);
    expect(shopRes.items[0].stockQuantity).toBe(10);
    expect(shopRes.items[0].variants.length).toBe(2);

    const shopDeleteDelta = await shopify.handleWebhook({ 'x-shopify-topic': 'products/delete' }, { id: 9901 });
    expect(shopDeleteDelta.deactivatedExternalIds).toEqual(['9901']);

    const custom = createMerchantConnector(ConnectorType.CUSTOM_API);
    const deltaWebhook = await custom.handleWebhook(
      {},
      {
        eventType: 'inventory.delta',
        items: [{ id: 'ext-77', sku: 'API-77', title: 'Synced API Bundle', pricePi: 15, stockQuantity: 2 }],
        deactivatedExternalIds: ['ext-old-1'],
      }
    );
    expect(deltaWebhook.items.length).toBe(1);
    expect(deltaWebhook.deactivatedExternalIds).toEqual(['ext-old-1']);

    expect(normalizeGenericProductRecord({ title: 'ab', pricePi: 5 }, ConnectorSourceType.API)).toBeNull();
    expect(woo.reportSyncStatus('2026-12-23T00:00:00Z', 'HEALTHY', null).status).toBe('HEALTHY');
  });
});
