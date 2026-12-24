import { Router } from 'express';
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import {
  addStroops,
  multiplyBpsStroops,
  piToStroops,
  stroopsToPi,
  subStroops,
} from '../../../../packages/payment-core/src/decimal-money.ts';
import { calculateCommission } from '../../../../packages/payment-core/src/commission-engine.ts';
import { matchPurchaseRequestToListings } from '../../../../packages/matching-engine/src/matcher.ts';
import {
  deriveAvailabilityStatus,
  sanitizeHttpsImageUrl,
} from '../../../../packages/shared/src/merchant-connector.ts';
import {
  isOrderEligibleForReturn,
  mapLifecycleStageToLegacyOrderStatus,
  normalizeLifecycleStage,
  STAGE_LABELS,
  validateLifecycleTransition,
} from '../../../../packages/shared/src/order-lifecycle.ts';
import {
  AvailabilityStatus,
  OrderLifecycleStage,
  PlanTier,
  UserRole,
  type CartItemSummary,
} from '../../../../packages/shared/src/types.ts';
import {
  createGuestCheckoutToken,
  inspectAndVerifyGuestCheckoutToken,
  isSafeEvidenceRefOrUrl,
  verifyGuestCheckoutToken,
} from '../../../../packages/security/src/crypto.ts';
import { getSessionSecret } from '../config/env.ts';
import { requireAuth, requireRole, writeAuditLog } from '../middleware/security.ts';

function isMissingSchemaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /no such table|no such column|has no column named/i.test(msg);
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

const ShippingAddressSchema = z.object({
  recipientName: z.string().trim().min(2).max(120),
  line1: z.string().trim().min(3).max(200),
  line2: z.string().trim().max(200).optional(),
  city: z.string().trim().min(2).max(100),
  stateOrProvince: z.string().trim().max(100).optional(),
  postalCode: z.string().trim().min(2).max(32),
  countryCode: z.string().trim().min(2).max(40),
  phone: z.string().trim().max(40).optional(),
});

function buildApiCartSummary(db: Database.Database, cartId: string | null) {
  if (!cartId) {
    return {
      id: null,
      items: [] as CartItemSummary[],
      itemCount: 0,
      merchantCount: 0,
      subtotalPi: '0',
      discountPi: '0',
      totalPi: '0',
      merchantGroups: [] as Array<{
        merchantId: string;
        merchantName: string;
        itemCount: number;
        subtotalPi: string;
        discountPi: string;
        totalPi: string;
        items: CartItemSummary[];
      }>,
    };
  }

  const rawItems = db
    .prepare(
      `SELECT ci.*, m.business_name
       FROM cart_items ci
       JOIN merchants m ON m.id = ci.merchant_id
       WHERE ci.cart_id = ?
       ORDER BY ci.added_at ASC`
    )
    .all(cartId) as Array<Record<string, unknown>>;

  const items: CartItemSummary[] = [];
  const merchantGroupsMap = new Map<
    string,
    {
      merchantId: string;
      merchantName: string;
      itemCount: number;
      subtotalStroops: number;
      discountStroops: number;
      totalStroops: number;
      items: CartItemSummary[];
    }
  >();

  let grandSubtotalStroops = 0;
  let grandDiscountStroops = 0;
  let grandTotalStroops = 0;
  let itemCount = 0;

  for (const row of rawItems) {
    const listingType = String(row.listing_type) as 'PRODUCT' | 'SERVICE';
    const listingId = String(row.listing_id);
    const quantity = Math.max(1, Number(row.quantity || 1));
    const merchantId = String(row.merchant_id);
    const merchantName = String(row.business_name || 'Merchant');

    let unitStroops = 0;
    let discountBps = 0;
    let title = 'Unavailable Listing';
    let sku = String(row.variant_sku || listingId);
    let availableStock: number | null = null;
    let availabilityStatus = AvailabilityStatus.DISCONTINUED;
    let imageUrl: string | null = null;

    if (listingType === 'PRODUCT') {
      const prod = db
        .prepare(
          `SELECT p.*, i.quantity_available
           FROM products p
           JOIN inventory i ON i.product_id = p.id
           WHERE p.id = ?`
        )
        .get(listingId) as Record<string, unknown> | undefined;

      if (prod) {
        title = String(prod.title);
        sku = String(prod.sku || listingId);
        unitStroops = Number(prod.price_stroops);
        discountBps = Number(prod.discount_bps || 0);
        availableStock = Number(prod.quantity_available || 0);
        const isActive = Number(prod.is_active) === 1;
        availabilityStatus = deriveAvailabilityStatus(availableStock, isActive);
        imageUrl = typeof prod.image_url === 'string' ? prod.image_url : null;

        if (row.variant_sku) {
          const variants = safeJsonParse<Array<{ sku?: string; pricePi?: string }>>(prod.variants_json, []);
          const matchedVariant = variants.find((v) => v.sku === String(row.variant_sku));
          if (matchedVariant?.pricePi) {
            try {
              unitStroops = piToStroops(matchedVariant.pricePi);
            } catch {
              // Ignore malformed override
            }
          }
        }
      }
    } else {
      const srv = db.prepare('SELECT * FROM services WHERE id = ?').get(listingId) as
        | Record<string, unknown>
        | undefined;
      if (srv) {
        title = String(srv.title);
        sku = String(srv.service_code || listingId);
        unitStroops = Number(srv.rate_stroops);
        availableStock = null;
        availabilityStatus =
          Number(srv.is_active) === 1 ? AvailabilityStatus.IN_STOCK : AvailabilityStatus.DISCONTINUED;
        imageUrl = typeof srv.image_url === 'string' ? srv.image_url : null;
      }
    }

    const lineGrossStroops = unitStroops * quantity;
    const lineDiscountStroops = discountBps > 0 ? multiplyBpsStroops(lineGrossStroops, discountBps) : 0;
    const lineTotalStroops = Math.max(0, subStroops(lineGrossStroops, lineDiscountStroops));
    const effectiveUnitStroops = quantity > 0 ? Math.max(0, Math.round(lineTotalStroops / quantity)) : unitStroops;

    const summaryItem: CartItemSummary = {
      id: String(row.id),
      listingType,
      listingId,
      merchantId,
      merchantName,
      title,
      sku,
      variantSku: row.variant_sku ? String(row.variant_sku) : null,
      variantLabel: row.variant_label ? String(row.variant_label) : null,
      quantity,
      unitPricePi: stroopsToPi(unitStroops),
      effectiveUnitPricePi: stroopsToPi(effectiveUnitStroops),
      lineTotalPi: stroopsToPi(lineTotalStroops),
      availableStock,
      availabilityStatus,
      imageUrl,
    };

    items.push(summaryItem);
    itemCount += quantity;
    grandSubtotalStroops = addStroops(grandSubtotalStroops, lineGrossStroops);
    grandDiscountStroops = addStroops(grandDiscountStroops, lineDiscountStroops);
    grandTotalStroops = addStroops(grandTotalStroops, lineTotalStroops);

    const existingGroup = merchantGroupsMap.get(merchantId) ?? {
      merchantId,
      merchantName,
      itemCount: 0,
      subtotalStroops: 0,
      discountStroops: 0,
      totalStroops: 0,
      items: [],
    };
    existingGroup.itemCount += quantity;
    existingGroup.subtotalStroops = addStroops(existingGroup.subtotalStroops, lineGrossStroops);
    existingGroup.discountStroops = addStroops(existingGroup.discountStroops, lineDiscountStroops);
    existingGroup.totalStroops = addStroops(existingGroup.totalStroops, lineTotalStroops);
    existingGroup.items.push(summaryItem);
    merchantGroupsMap.set(merchantId, existingGroup);
  }

  return {
    id: cartId,
    items,
    itemCount,
    merchantCount: merchantGroupsMap.size,
    subtotalPi: stroopsToPi(grandSubtotalStroops),
    discountPi: stroopsToPi(grandDiscountStroops),
    totalPi: stroopsToPi(grandTotalStroops),
    merchantGroups: Array.from(merchantGroupsMap.values()).map((g) => ({
      merchantId: g.merchantId,
      merchantName: g.merchantName,
      itemCount: g.itemCount,
      subtotalPi: stroopsToPi(g.subtotalStroops),
      discountPi: stroopsToPi(g.discountStroops),
      totalPi: stroopsToPi(g.totalStroops),
      items: g.items,
    })),
  };
}

function resolveApiActiveCart(
  db: Database.Database,
  userId: string | undefined,
  guestSessionId: string | undefined,
  createIfMissing: boolean
): string | null {
  if (userId) {
    const existing = db
      .prepare("SELECT id FROM shopping_carts WHERE user_id = ? AND status = 'ACTIVE' ORDER BY updated_at DESC LIMIT 1")
      .get(userId) as { id: string } | undefined;

    if (guestSessionId && guestSessionId.length >= 12 && guestSessionId.length <= 128) {
      const guestCart = db
        .prepare("SELECT id FROM shopping_carts WHERE guest_session_id = ? AND user_id IS NULL AND status = 'ACTIVE' ORDER BY updated_at DESC LIMIT 1")
        .get(guestSessionId) as { id: string } | undefined;
      if (guestCart) {
        if (!existing) {
          db.prepare("UPDATE shopping_carts SET user_id = ?, updated_at = datetime('now') WHERE id = ? AND user_id IS NULL").run(
            userId,
            guestCart.id
          );
          return guestCart.id;
        }
        const guestItems = db
          .prepare('SELECT id, listing_type, listing_id, variant_sku, quantity FROM cart_items WHERE cart_id = ?')
          .all(guestCart.id) as Array<{ id: string; listing_type: string; listing_id: string; variant_sku: string | null; quantity: number }>;
        for (const gi of guestItems) {
          const existingLine = db
            .prepare(
              `SELECT id FROM cart_items
               WHERE cart_id = ? AND listing_type = ? AND listing_id = ?
                 AND COALESCE(variant_sku, '') = COALESCE(?, '')`
            )
            .get(existing.id, gi.listing_type, gi.listing_id, gi.variant_sku || '') as { id: string } | undefined;
          if (existingLine) {
            db.prepare("UPDATE cart_items SET quantity = quantity + ?, updated_at = datetime('now') WHERE id = ?").run(
              gi.quantity,
              existingLine.id
            );
          } else {
            db.prepare("UPDATE cart_items SET cart_id = ?, updated_at = datetime('now') WHERE id = ?").run(
              existing.id,
              gi.id
            );
          }
        }
        db.prepare("UPDATE shopping_carts SET status = 'ABANDONED', updated_at = datetime('now') WHERE id = ?").run(
          guestCart.id
        );
        return existing.id;
      }
    }

    if (existing) return existing.id;
    if (!createIfMissing) return null;
    const cartId = `crt_${crypto.randomUUID().replace(/-/g, '')}`;
    db.prepare("INSERT INTO shopping_carts (id, user_id, guest_session_id, status) VALUES (?, ?, ?, 'ACTIVE')").run(
      cartId,
      userId,
      guestSessionId || null
    );
    return cartId;
  }

  if (guestSessionId && guestSessionId.length >= 12 && guestSessionId.length <= 128) {
    const existing = db
      .prepare("SELECT id FROM shopping_carts WHERE guest_session_id = ? AND status = 'ACTIVE' ORDER BY updated_at DESC LIMIT 1")
      .get(guestSessionId) as { id: string } | undefined;
    if (existing) return existing.id;
    if (!createIfMissing) return null;
    const cartId = `crt_${crypto.randomUUID().replace(/-/g, '')}`;
    db.prepare("INSERT INTO shopping_carts (id, user_id, guest_session_id, status) VALUES (?, NULL, ?, 'ACTIVE')").run(
      cartId,
      guestSessionId
    );
    return cartId;
  }

  return null;
}

export function createCommerceRouter(db: Database.Database): Router {
  const router = Router();

  router.get('/public-metrics', (_req, res) => {
    const merchants = db.prepare("SELECT COUNT(*) as total, SUM(CASE WHEN verification_status = 'VERIFIED' THEN 1 ELSE 0 END) as verified FROM merchants").get() as { total: number; verified: number };
    const stores = db.prepare("SELECT COUNT(*) as total FROM merchant_stores WHERE integration_status = 'CONNECTED'").get() as { total: number };
    const products = db.prepare('SELECT COUNT(*) as total FROM products WHERE is_active = 1').get() as { total: number };
    const services = db.prepare('SELECT COUNT(*) as total FROM services WHERE is_active = 1').get() as { total: number };
    const payments = db.prepare("SELECT COUNT(*) as completed_count, COALESCE(SUM(amount_stroops), 0) as volume_stroops FROM payments WHERE status = 'COMPLETED'").get() as { completed_count: number; volume_stroops: number };

    return res.json({
      merchantsRegistered: merchants.total || 0,
      merchantsVerified: merchants.verified || 0,
      connectedStores: stores.total || 0,
      activeListings: (products.total || 0) + (services.total || 0),
      completedTransactions: payments.completed_count || 0,
      completedVolumePi: stroopsToPi(payments.volume_stroops || 0),
    });
  });

  router.get('/categories', (_req, res) => {
    const rows = db.prepare('SELECT id, slug, name, description FROM categories ORDER BY name ASC').all();
    return res.json({ categories: rows });
  });

  router.get('/listings', (req, res) => {
    const categoryId = typeof req.query.categoryId === 'string' && req.query.categoryId.trim() ? req.query.categoryId.trim() : null;
    const categorySlug = typeof req.query.category === 'string' && req.query.category.trim() ? req.query.category.trim().toLowerCase() : null;
    const search = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    const availabilityFilter = typeof req.query.availability === 'string' ? req.query.availability.trim().toUpperCase() || null : null;
    const merchantIdFilter = typeof req.query.merchantId === 'string' ? req.query.merchantId.trim() || null : null;

    const products = db
      .prepare(
        `SELECT p.*, i.quantity_available, i.reserved_quantity, m.business_name, m.verification_status, m.reputation_avg_x100, m.country, m.plan_tier, c.name as category_name, c.slug as category_slug
         FROM products p
         JOIN inventory i ON i.product_id = p.id
         JOIN merchants m ON m.id = p.merchant_id
         JOIN categories c ON c.id = p.category_id
         WHERE p.is_active = 1 AND m.verification_status NOT IN ('SUSPENDED', 'REJECTED')
         ORDER BY p.created_at DESC`
      )
      .all() as Array<Record<string, unknown>>;

    const services = db
      .prepare(
        `SELECT s.*, m.business_name, m.verification_status, m.reputation_avg_x100, m.country, m.plan_tier, c.name as category_name, c.slug as category_slug
         FROM services s
         JOIN merchants m ON m.id = s.merchant_id
         JOIN categories c ON c.id = s.category_id
         WHERE s.is_active = 1 AND m.verification_status NOT IN ('SUSPENDED', 'REJECTED')
         ORDER BY s.created_at DESC`
      )
      .all() as Array<Record<string, unknown>>;

    const matchesCategory = (row: Record<string, unknown>) => {
      if (merchantIdFilter && String(row.merchant_id) !== merchantIdFilter) return false;
      if (categoryId && String(row.category_id) !== categoryId) return false;
      if (
        categorySlug &&
        String(row.category_slug || '').toLowerCase() !== categorySlug &&
        String(row.category_id || '').toLowerCase() !== categorySlug
      ) {
        return false;
      }
      return true;
    };

    const filteredProducts = products
      .map((p): Record<string, unknown> => {
        const qty = Number(p.quantity_available || 0);
        const availabilityStatus =
          (p.availability_status ? String(p.availability_status) : '') ||
          deriveAvailabilityStatus(qty, Number(p.is_active) === 1);
        return {
          ...p,
          listingType: 'PRODUCT',
          pricePi: stroopsToPi(Number(p.price_stroops)),
          availability_status: availabilityStatus,
          availabilityStatus,
          variants: safeJsonParse(p.variants_json, []),
          attributes: safeJsonParse(p.attributes_json, {}),
          sourceType: String(p.source_type || 'MANUAL'),
        };
      })
      .filter((p) => {
        if (!matchesCategory(p)) return false;
        if (availabilityFilter && p.availabilityStatus !== availabilityFilter) return false;
        if (
          search &&
          !String(p.title || '').toLowerCase().includes(search) &&
          !String(p.description || '').toLowerCase().includes(search) &&
          !String(p.sku || '').toLowerCase().includes(search)
        ) {
          return false;
        }
        return true;
      });

    const filteredServices = services
      .filter((s) => matchesCategory(s) && (!search || String(s.title).toLowerCase().includes(search) || String(s.description).toLowerCase().includes(search)))
      .map((s) => ({
        ...s,
        listingType: 'SERVICE',
        pricePi: stroopsToPi(Number(s.rate_stroops)),
        availabilityStatus: AvailabilityStatus.IN_STOCK,
        variants: [],
        attributes: {},
      }));

    return res.json({
      products: filteredProducts,
      services: filteredServices,
    });
  });

  router.get('/listings/:id', (req, res) => {
    const id = req.params.id;
    const prod = db
      .prepare(
        `SELECT p.*, i.quantity_available, i.reserved_quantity, m.business_name, m.verification_status, m.reputation_avg_x100, m.country, m.plan_tier, m.support_email, c.name as category_name, c.slug as category_slug
         FROM products p
         JOIN inventory i ON i.product_id = p.id
         JOIN merchants m ON m.id = p.merchant_id
         JOIN categories c ON c.id = p.category_id
         WHERE p.id = ? AND p.is_active = 1 AND m.verification_status NOT IN ('SUSPENDED', 'REJECTED')`
      )
      .get(id) as Record<string, unknown> | undefined;

    if (prod) {
      const reviews = db
        .prepare(
          `SELECT r.rating, r.comment, r.created_at, u.full_name as buyer_name
           FROM reviews r
           JOIN users u ON u.id = r.buyer_user_id
           WHERE r.merchant_id = ?
           ORDER BY r.created_at DESC
           LIMIT 5`
        )
        .all(String(prod.merchant_id));

      const qty = Number(prod.quantity_available || 0);
      const availabilityStatus =
        (prod.availability_status ? String(prod.availability_status) : '') ||
        deriveAvailabilityStatus(qty, Number(prod.is_active) === 1);

      return res.json({
        listing: {
          ...prod,
          listingType: 'PRODUCT',
          pricePi: stroopsToPi(Number(prod.price_stroops)),
          availabilityStatus,
          variants: safeJsonParse(prod.variants_json, []),
          attributes: safeJsonParse(prod.attributes_json, {}),
          sourceType: String(prod.source_type || 'MANUAL'),
        },
        reviews,
      });
    }

    const srv = db
      .prepare(
        `SELECT s.*, m.business_name, m.verification_status, m.reputation_avg_x100, m.country, m.plan_tier, m.support_email, c.name as category_name, c.slug as category_slug
         FROM services s
         JOIN merchants m ON m.id = s.merchant_id
         JOIN categories c ON c.id = s.category_id
         WHERE s.id = ? AND s.is_active = 1 AND m.verification_status NOT IN ('SUSPENDED', 'REJECTED')`
      )
      .get(id) as Record<string, unknown> | undefined;

    if (srv) {
      return res.json({
        listing: {
          ...srv,
          listingType: 'SERVICE',
          pricePi: stroopsToPi(Number(srv.rate_stroops)),
          availabilityStatus: AvailabilityStatus.IN_STOCK,
          variants: [],
          attributes: {},
        },
        reviews: [],
      });
    }

    return res.status(404).json({ error: 'LISTING_NOT_FOUND' });
  });

  // =========================================================================
  // Persistent Shopping Cart API
  // =========================================================================
  router.get('/cart', (req, res) => {
    const userId = req.auth?.authType === 'SESSION' ? req.auth.userId : undefined;
    const guestSessionId = typeof req.headers['x-cart-session'] === 'string' ? req.headers['x-cart-session'].trim() : undefined;
    try {
      const cartId = resolveApiActiveCart(db, userId, guestSessionId, false);
      return res.json({ cart: buildApiCartSummary(db, cartId) });
    } catch (err) {
      if (isMissingSchemaError(err)) {
        return res.json({ cart: buildApiCartSummary(db, null) });
      }
      throw err;
    }
  });

  router.post('/cart/items', (req, res) => {
    const parsed = z
      .object({
        listingType: z.enum(['PRODUCT', 'SERVICE']),
        listingId: z.string().min(4),
        variantSku: z.string().max(64).optional().nullable(),
        variantLabel: z.string().max(120).optional().nullable(),
        quantity: z.number().int().min(1).max(1000).default(1),
      })
      .safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });

    const userId = req.auth?.authType === 'SESSION' ? req.auth.userId : undefined;
    const guestSessionId = typeof req.headers['x-cart-session'] === 'string' ? req.headers['x-cart-session'].trim() : undefined;
    if (!userId && (!guestSessionId || guestSessionId.length < 12)) {
      return res.status(400).json({
        error: 'CART_SESSION_REQUIRED',
        message: 'Sign in or provide an X-Cart-Session identifier to persist cart items.',
      });
    }

    const d = parsed.data;
    let merchantId = '';

    if (d.listingType === 'PRODUCT') {
      const prod = db
        .prepare(
          `SELECT p.id, p.merchant_id, i.quantity_available, m.verification_status
           FROM products p
           JOIN inventory i ON i.product_id = p.id
           JOIN merchants m ON m.id = p.merchant_id
           WHERE p.id = ? AND p.is_active = 1`
        )
        .get(d.listingId) as { id: string; merchant_id: string; quantity_available: number; verification_status: string } | undefined;

      if (!prod) return res.status(404).json({ error: 'PRODUCT_NOT_FOUND' });
      if (prod.verification_status === 'SUSPENDED' || prod.verification_status === 'REJECTED') {
        return res.status(403).json({ error: 'MERCHANT_UNAVAILABLE' });
      }
      if (Number(prod.quantity_available) < d.quantity) {
        return res.status(409).json({ error: 'INSUFFICIENT_INVENTORY', message: 'Requested quantity exceeds available stock.' });
      }
      merchantId = prod.merchant_id;
    } else {
      const srv = db
        .prepare(
          `SELECT s.id, s.merchant_id, m.verification_status
           FROM services s
           JOIN merchants m ON m.id = s.merchant_id
           WHERE s.id = ? AND s.is_active = 1`
        )
        .get(d.listingId) as { id: string; merchant_id: string; verification_status: string } | undefined;
      if (!srv) return res.status(404).json({ error: 'SERVICE_NOT_FOUND' });
      if (srv.verification_status === 'SUSPENDED' || srv.verification_status === 'REJECTED') {
        return res.status(403).json({ error: 'MERCHANT_UNAVAILABLE' });
      }
      merchantId = srv.merchant_id;
    }

    const cartId = resolveApiActiveCart(db, userId, guestSessionId, true)!;
    const variantSku = d.variantSku ? d.variantSku.trim() : '';

    const existingItem = db
      .prepare(
        `SELECT id, quantity FROM cart_items
         WHERE cart_id = ? AND listing_type = ? AND listing_id = ? AND COALESCE(variant_sku, '') = ?`
      )
      .get(cartId, d.listingType, d.listingId, variantSku) as { id: string; quantity: number } | undefined;

    if (existingItem) {
      const nextQty = existingItem.quantity + d.quantity;
      if (d.listingType === 'PRODUCT') {
        const inv = db.prepare('SELECT quantity_available FROM inventory WHERE product_id = ?').get(d.listingId) as { quantity_available: number } | undefined;
        if (Number(inv?.quantity_available || 0) < nextQty) {
          return res.status(409).json({ error: 'INSUFFICIENT_INVENTORY', message: 'Combined cart quantity exceeds available stock.' });
        }
      }
      db.prepare("UPDATE cart_items SET quantity = ?, variant_label = COALESCE(?, variant_label), updated_at = datetime('now') WHERE id = ?").run(
        nextQty,
        d.variantLabel ?? null,
        existingItem.id
      );
    } else {
      db.prepare(
        `INSERT INTO cart_items (id, cart_id, listing_type, listing_id, merchant_id, variant_sku, variant_label, quantity)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        `cit_${crypto.randomUUID().replace(/-/g, '')}`,
        cartId,
        d.listingType,
        d.listingId,
        merchantId,
        variantSku || null,
        d.variantLabel ?? null,
        d.quantity
      );
    }

    db.prepare("UPDATE shopping_carts SET updated_at = datetime('now') WHERE id = ?").run(cartId);
    return res.status(201).json({ cart: buildApiCartSummary(db, cartId) });
  });

  router.patch('/cart/items/:itemId', (req, res) => {
    const parsed = z.object({ quantity: z.number().int().min(0).max(1000) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'VALIDATION_ERROR' });

    const userId = req.auth?.authType === 'SESSION' ? req.auth.userId : undefined;
    const guestSessionId = typeof req.headers['x-cart-session'] === 'string' ? req.headers['x-cart-session'].trim() : undefined;
    const cartId = resolveApiActiveCart(db, userId, guestSessionId, false);
    if (!cartId) return res.status(404).json({ error: 'CART_NOT_FOUND' });

    const item = db
      .prepare('SELECT id, listing_type, listing_id FROM cart_items WHERE id = ? AND cart_id = ?')
      .get(req.params.itemId, cartId) as { id: string; listing_type: string; listing_id: string } | undefined;
    if (!item) return res.status(404).json({ error: 'CART_ITEM_NOT_FOUND' });

    if (parsed.data.quantity === 0) {
      db.prepare('DELETE FROM cart_items WHERE id = ?').run(item.id);
    } else {
      if (item.listing_type === 'PRODUCT') {
        const inv = db.prepare('SELECT quantity_available FROM inventory WHERE product_id = ?').get(item.listing_id) as { quantity_available: number } | undefined;
        if (Number(inv?.quantity_available || 0) < parsed.data.quantity) {
          return res.status(409).json({ error: 'INSUFFICIENT_INVENTORY', message: 'Requested quantity exceeds available stock.' });
        }
      }
      db.prepare("UPDATE cart_items SET quantity = ?, updated_at = datetime('now') WHERE id = ?").run(parsed.data.quantity, item.id);
    }

    return res.json({ cart: buildApiCartSummary(db, cartId) });
  });

  router.delete('/cart/items/:itemId', (req, res) => {
    const userId = req.auth?.authType === 'SESSION' ? req.auth.userId : undefined;
    const guestSessionId = typeof req.headers['x-cart-session'] === 'string' ? req.headers['x-cart-session'].trim() : undefined;
    const cartId = resolveApiActiveCart(db, userId, guestSessionId, false);
    if (!cartId) return res.status(404).json({ error: 'CART_NOT_FOUND' });
    db.prepare('DELETE FROM cart_items WHERE id = ? AND cart_id = ?').run(req.params.itemId, cartId);
    return res.json({ cart: buildApiCartSummary(db, cartId) });
  });

  router.delete('/cart', (req, res) => {
    const userId = req.auth?.authType === 'SESSION' ? req.auth.userId : undefined;
    const guestSessionId = typeof req.headers['x-cart-session'] === 'string' ? req.headers['x-cart-session'].trim() : undefined;
    const cartId = resolveApiActiveCart(db, userId, guestSessionId, false);
    if (cartId) db.prepare('DELETE FROM cart_items WHERE cart_id = ?').run(cartId);
    return res.json({ cart: buildApiCartSummary(db, cartId) });
  });

  // Buyer purchase requests + automated genuine matching engine
  router.get('/purchase-requests', (_req, res) => {
    const requests = db
      .prepare(
        `SELECT pr.*, c.name as category_name
         FROM purchase_requests pr
         JOIN categories c ON c.id = pr.category_id
         WHERE pr.status != 'SPAM_FLAGGED'
         ORDER BY pr.created_at DESC
         LIMIT 50`
      )
      .all() as Array<Record<string, unknown>>;

    const enriched = requests.map((r) => {
      const matches = db
        .prepare(
          `SELECT mt.*, m.business_name, m.verification_status
           FROM matches mt
           JOIN merchants m ON m.id = mt.merchant_id
           WHERE mt.purchase_request_id = ?
           ORDER BY mt.match_score DESC`
        )
        .all(String(r.id));
      const offers = db
        .prepare(
          `SELECT so.*, m.business_name, m.verification_status
           FROM seller_offers so
           JOIN merchants m ON m.id = so.merchant_id
           WHERE so.purchase_request_id = ?
           ORDER BY so.offered_price_stroops ASC`
        )
        .all(String(r.id)) as Array<Record<string, unknown>>;

      return {
        ...r,
        maxPricePi: stroopsToPi(Number(r.max_price_stroops)),
        matches,
        offers: offers.map((o) => ({
          ...o,
          offeredPricePi: stroopsToPi(Number(o.offered_price_stroops)),
        })),
      };
    });

    return res.json({ purchaseRequests: enriched });
  });

  router.post('/purchase-requests', requireAuth, (req, res) => {
    const schema = z.object({
      categoryId: z.string().min(2),
      title: z.string().min(4).max(160),
      specifications: z.string().min(10).max(2000),
      maxPricePi: z.union([z.string(), z.number()]),
      quantity: z.number().int().min(1).max(100_000).default(1),
      deliveryRegion: z.string().min(2).max(80).default('GLOBAL'),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });

    const recentOpen = db
      .prepare("SELECT COUNT(*) as cnt FROM purchase_requests WHERE buyer_user_id = ? AND created_at > datetime('now', '-1 hour')")
      .get(req.auth!.userId) as { cnt: number };
    if (recentOpen.cnt >= 10) {
      return res.status(429).json({ error: 'SPAM_THROTTLE', message: 'Purchase request hourly limit reached' });
    }

    let maxPriceStroops: number;
    try {
      maxPriceStroops = piToStroops(parsed.data.maxPricePi);
    } catch (e) {
      return res.status(400).json({ error: 'INVALID_PI_AMOUNT', message: (e as Error).message });
    }

    const requestId = `req_${crypto.randomUUID().replace(/-/g, '')}`;

    const productRows = db
      .prepare(
        `SELECT p.id, p.merchant_id, p.category_id, p.title, p.description, p.price_stroops, p.delivery_regions_json,
                i.quantity_available, m.verification_status, m.reputation_avg_x100
         FROM products p
         JOIN inventory i ON i.product_id = p.id
         JOIN merchants m ON m.id = p.merchant_id
         WHERE p.is_active = 1 AND m.verification_status NOT IN ('SUSPENDED', 'REJECTED')`
      )
      .all() as Array<Record<string, unknown>>;

    const serviceRows = db
      .prepare(
        `SELECT s.id, s.merchant_id, s.category_id, s.title, s.description, s.rate_stroops, s.delivery_regions_json,
                m.verification_status, m.reputation_avg_x100
         FROM services s
         JOIN merchants m ON m.id = s.merchant_id
         WHERE s.is_active = 1 AND m.verification_status NOT IN ('SUSPENDED', 'REJECTED')`
      )
      .all() as Array<Record<string, unknown>>;

    const candidates = [
      ...productRows.map((p) => ({
        id: String(p.id),
        merchantId: String(p.merchant_id),
        listingType: 'PRODUCT' as const,
        categoryId: String(p.category_id),
        title: String(p.title),
        description: String(p.description),
        priceStroops: Number(p.price_stroops),
        availableStock: Number(p.quantity_available),
        deliveryRegions: JSON.parse(String(p.delivery_regions_json)) as string[],
        merchantVerified: p.verification_status === 'VERIFIED',
        reputationScore: Number(p.reputation_avg_x100) / 100,
      })),
      ...serviceRows.map((s) => ({
        id: String(s.id),
        merchantId: String(s.merchant_id),
        listingType: 'SERVICE' as const,
        categoryId: String(s.category_id),
        title: String(s.title),
        description: String(s.description),
        priceStroops: Number(s.rate_stroops),
        availableStock: 999999,
        deliveryRegions: JSON.parse(String(s.delivery_regions_json)) as string[],
        merchantVerified: s.verification_status === 'VERIFIED',
        reputationScore: Number(s.reputation_avg_x100) / 100,
      })),
    ];

    const matches = matchPurchaseRequestToListings(
      {
        id: requestId,
        categoryId: parsed.data.categoryId,
        title: parsed.data.title,
        maxPriceStroops,
        quantity: parsed.data.quantity,
        deliveryRegion: parsed.data.deliveryRegion,
      },
      candidates
    );

    const tx = db.transaction(() => {
      db.prepare(
        `INSERT INTO purchase_requests (id, buyer_user_id, category_id, title, specifications, max_price_stroops, quantity, delivery_region, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        requestId,
        req.auth!.userId,
        parsed.data.categoryId,
        parsed.data.title,
        parsed.data.specifications,
        maxPriceStroops,
        parsed.data.quantity,
        parsed.data.deliveryRegion,
        matches.length > 0 ? 'MATCHED' : 'OPEN'
      );

      for (const m of matches.slice(0, 10)) {
        db.prepare(
          `INSERT INTO matches (id, purchase_request_id, merchant_id, listing_type, listing_id, match_score, reasons_json, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'SUGGESTED')`
        ).run(
          `mtc_${crypto.randomUUID().replace(/-/g, '')}`,
          requestId,
          m.merchantId,
          m.listingType,
          m.listingId,
          m.score,
          JSON.stringify(m.reasons)
        );
      }
    });
    tx();

    return res.status(201).json({ requestId, matchesFound: matches.length, matches });
  });

  router.post('/seller-offers', requireAuth, requireRole(UserRole.MERCHANT), (req, res) => {
    const schema = z.object({
      purchaseRequestId: z.string().min(4),
      listingType: z.enum(['PRODUCT', 'SERVICE']),
      listingId: z.string().min(4),
      offeredPricePi: z.union([z.string(), z.number()]),
      deliveryTerms: z.string().min(5).max(500),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'VALIDATION_ERROR' });

    const merchantId = req.auth!.merchantId;
    if (!merchantId) {
      return res.status(403).json({ error: 'MERCHANT_ACCOUNT_REQUIRED' });
    }

    const purchaseRequest = db
      .prepare("SELECT id, status FROM purchase_requests WHERE id = ? AND status != 'SPAM_FLAGGED'")
      .get(parsed.data.purchaseRequestId) as { id: string; status: string } | undefined;
    if (!purchaseRequest) {
      return res.status(404).json({ error: 'PURCHASE_REQUEST_NOT_FOUND' });
    }

    const listingTable = parsed.data.listingType === 'PRODUCT' ? 'products' : 'services';
    const ownedListing = db
      .prepare(`SELECT id, merchant_id FROM ${listingTable} WHERE id = ? AND is_active = 1`)
      .get(parsed.data.listingId) as { id: string; merchant_id: string } | undefined;
    if (!ownedListing) {
      return res.status(404).json({ error: 'LISTING_NOT_FOUND' });
    }
    if (ownedListing.merchant_id !== merchantId) {
      return res.status(403).json({
        error: 'FORBIDDEN',
        message: 'You can only submit offers referencing your own merchant listings.',
      });
    }

    let offeredPriceStroops: number;
    try {
      offeredPriceStroops = piToStroops(parsed.data.offeredPricePi);
    } catch (e) {
      return res.status(400).json({ error: 'INVALID_PI_AMOUNT', message: (e as Error).message });
    }
    if (offeredPriceStroops <= 0) {
      return res.status(400).json({ error: 'INVALID_PI_AMOUNT', message: 'Offer price must be greater than zero' });
    }

    const existingOffer = db
      .prepare('SELECT id FROM seller_offers WHERE purchase_request_id = ? AND merchant_id = ? AND listing_id = ?')
      .get(parsed.data.purchaseRequestId, merchantId, parsed.data.listingId);
    if (existingOffer) {
      return res.status(409).json({ error: 'OFFER_ALREADY_EXISTS' });
    }

    const offerId = `ofr_${crypto.randomUUID().replace(/-/g, '')}`;

    db.prepare(
      `INSERT INTO seller_offers (id, purchase_request_id, merchant_id, listing_type, listing_id, offered_price_stroops, delivery_terms)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      offerId,
      parsed.data.purchaseRequestId,
      merchantId,
      parsed.data.listingType,
      parsed.data.listingId,
      offeredPriceStroops,
      parsed.data.deliveryTerms
    );

    writeAuditLog(db, {
      actorUserId: req.auth!.userId,
      actorRole: req.auth!.role,
      action: 'SELLER_OFFER_SUBMITTED',
      entityType: 'seller_offer',
      entityId: offerId,
      natureOfChange: `Submitted seller offer of ${stroopsToPi(offeredPriceStroops)} Pi for purchase request ${parsed.data.purchaseRequestId}`,
      ipAddress: req.ip,
    });

    return res.status(201).json({ offerId, offeredPriceStroops });
  });

  // =========================================================================
  // Multi-Item Cart Checkout (Atomic Transaction + Reservations)
  // =========================================================================
  router.post('/orders/checkout-cart', (req, res) => {
    const parsed = z
      .object({
        buyerEmail: z.string().trim().email().optional().or(z.literal('')),
        shippingAddress: ShippingAddressSchema.optional(),
        merchantId: z.string().optional(),
        sourcePlatform: z.string().max(40).default('DIRECT_WEB'),
      })
      .safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });

    const userId = req.auth?.authType === 'SESSION' ? req.auth.userId : undefined;
    const guestSessionId = typeof req.headers['x-cart-session'] === 'string' ? req.headers['x-cart-session'].trim() : undefined;
    const resolvedBuyerEmail =
      (parsed.data.buyerEmail ? parsed.data.buyerEmail.trim().toLowerCase() : '') ||
      (req.auth?.authType === 'SESSION' && req.auth.email ? req.auth.email.trim().toLowerCase() : '');

    if (!resolvedBuyerEmail && !userId) {
      return res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: 'Buyer email is required for guest cart checkout.',
      });
    }

    const cartId = resolveApiActiveCart(db, userId, guestSessionId, false);
    if (!cartId) return res.status(400).json({ error: 'CART_EMPTY', message: 'No active shopping cart found.' });

    const allItems = (db
      .prepare('SELECT * FROM cart_items WHERE cart_id = ? ORDER BY added_at ASC')
      .all(cartId) as Array<Record<string, unknown>>).filter(
      (r) => !parsed.data.merchantId || String(r.merchant_id) === parsed.data.merchantId
    );
    if (allItems.length === 0) {
      return res.status(400).json({ error: 'CART_EMPTY', message: 'Your shopping cart is empty.' });
    }

    const rawIdemKey = typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'].trim() : '';
    let scopedIdempotencyKey: string | null = null;
    if (rawIdemKey) {
      if (rawIdemKey.length < 8 || rawIdemKey.length > 128) {
        return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Idempotency-Key must be 8-128 chars.' });
      }
      scopedIdempotencyKey = `cart_checkout:${userId || guestSessionId || resolvedBuyerEmail}:${rawIdemKey}`;
      const existingIdem = db
        .prepare('SELECT response_status, response_body_json FROM idempotency_keys WHERE idempotency_key = ?')
        .get(scopedIdempotencyKey) as { response_status: number; response_body_json: string } | undefined;
      if (existingIdem) {
        res.setHeader('X-Idempotent-Replay', 'true');
        return res.status(existingIdem.response_status).json(JSON.parse(existingIdem.response_body_json));
      }
    }

    const shippingJson = parsed.data.shippingAddress ? JSON.stringify(parsed.data.shippingAddress) : null;

    class CheckoutConflictError extends Error {
      statusCode: number;
      code: string;
      constructor(statusCode: number, code: string, message: string) {
        super(message);
        this.statusCode = statusCode;
        this.code = code;
      }
    }

    const tx = db.transaction(() => {
      const grouped = new Map<string, Array<Record<string, unknown>>>();
      for (const item of allItems) {
        const mid = String(item.merchant_id);
        const list = grouped.get(mid) || [];
        list.push(item);
        grouped.set(mid, list);
      }

      const createdOrders: Array<Record<string, unknown>> = [];

      for (const [merchantId, mItems] of grouped.entries()) {
        const merchant = db
          .prepare('SELECT id, business_name, verification_status, country, support_email, plan_tier, custom_fee_bps FROM merchants WHERE id = ?')
          .get(merchantId) as Record<string, unknown> | undefined;
        if (!merchant || merchant.verification_status === 'SUSPENDED' || merchant.verification_status === 'REJECTED') {
          throw new CheckoutConflictError(403, 'MERCHANT_UNAVAILABLE', 'Merchant is suspended or unavailable.');
        }

        const orderId = `ord_${crypto.randomUUID().replace(/-/g, '')}`;
        const orderReference = `PTC-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
        let subtotalStroops = 0;
        let discountStroops = 0;
        let totalQty = 0;
        const resolvedLines: Array<{
          listingType: 'PRODUCT' | 'SERVICE';
          listingId: string;
          title: string;
          quantity: number;
          unitPriceStroops: number;
          lineGrossStroops: number;
        }> = [];

        for (const ci of mItems) {
          const listingType = String(ci.listing_type) as 'PRODUCT' | 'SERVICE';
          const listingId = String(ci.listing_id);
          const qty = Math.max(1, Number(ci.quantity || 1));

          if (listingType === 'PRODUCT') {
            const prod = db.prepare('SELECT * FROM products WHERE id = ? AND is_active = 1').get(listingId) as
              | Record<string, unknown>
              | undefined;
            if (!prod) {
              throw new CheckoutConflictError(409, 'PRODUCT_NOT_FOUND', `Product ${listingId} is no longer available.`);
            }
            const resUpdate = db
              .prepare(
                `UPDATE inventory
                 SET quantity_available = quantity_available - ?,
                     reserved_quantity = reserved_quantity + ?,
                     updated_at = datetime('now')
                 WHERE product_id = ? AND quantity_available >= ?`
              )
              .run(qty, qty, listingId, qty);
            if (resUpdate.changes < 1) {
              throw new CheckoutConflictError(
                409,
                'INSUFFICIENT_INVENTORY',
                `Insufficient stock available for "${String(prod.title)}".`
              );
            }

            let unitPriceStroops = Number(prod.price_stroops);
            if (ci.variant_sku) {
              const variants = safeJsonParse<Array<{ sku?: string; pricePi?: string }>>(prod.variants_json, []);
              const v = variants.find((x) => x.sku === String(ci.variant_sku));
              if (v?.pricePi) {
                try {
                  unitPriceStroops = piToStroops(v.pricePi);
                } catch {
                  // Keep base price
                }
              }
            }
            const lineGross = unitPriceStroops * qty;
            const dBps = Number(prod.discount_bps || 0);
            const lineDiscount = dBps > 0 ? multiplyBpsStroops(lineGross, dBps) : 0;

            subtotalStroops = addStroops(subtotalStroops, lineGross);
            discountStroops = addStroops(discountStroops, lineDiscount);
            totalQty += qty;
            resolvedLines.push({
              listingType: 'PRODUCT',
              listingId,
              title: ci.variant_label ? `${String(prod.title)} (${String(ci.variant_label)})` : String(prod.title),
              quantity: qty,
              unitPriceStroops,
              lineGrossStroops: lineGross,
            });
          } else {
            const srv = db.prepare('SELECT * FROM services WHERE id = ? AND is_active = 1').get(listingId) as
              | Record<string, unknown>
              | undefined;
            if (!srv) {
              throw new CheckoutConflictError(409, 'SERVICE_NOT_FOUND', `Service ${listingId} is no longer available.`);
            }
            const unitPriceStroops = Number(srv.rate_stroops);
            const lineGross = unitPriceStroops * qty;
            subtotalStroops = addStroops(subtotalStroops, lineGross);
            totalQty += qty;
            resolvedLines.push({
              listingType: 'SERVICE',
              listingId,
              title: String(srv.title),
              quantity: qty,
              unitPriceStroops,
              lineGrossStroops: lineGross,
            });
          }
        }

        const netBeforeFeeStroops = Math.max(1, subStroops(subtotalStroops, discountStroops));
        const commission = calculateCommission({
          grossStroops: netBeforeFeeStroops,
          planTier: (merchant.plan_tier as PlanTier) || PlanTier.FREE,
          merchantOverride: merchant.custom_fee_bps ? { feePercentageBps: Number(merchant.custom_fee_bps) } : undefined,
        });
        const guestCheckoutToken = createGuestCheckoutToken(orderId, merchantId, getSessionSecret());

        db.prepare(
          `INSERT INTO orders (id, order_reference, merchant_id, buyer_user_id, buyer_email, subtotal_stroops, discount_stroops, service_fee_stroops, total_stroops, status, lifecycle_stage, shipping_address_json, source_platform)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'AWAITING_PAYMENT', 'AWAITING_PAYMENT', ?, ?)`
        ).run(
          orderId,
          orderReference,
          merchantId,
          userId ?? null,
          resolvedBuyerEmail || '',
          subtotalStroops,
          discountStroops,
          commission.feeStroops,
          netBeforeFeeStroops,
          shippingJson,
          parsed.data.sourcePlatform
        );

        db.prepare(
          `INSERT INTO order_timeline_events (id, order_id, stage, actor_type, actor_user_id, title, description)
           VALUES (?, ?, 'AWAITING_PAYMENT', ?, ?, 'Order Created', ?)`
        ).run(
          `ote_${crypto.randomUUID().replace(/-/g, '')}`,
          orderId,
          userId ? 'BUYER' : 'SYSTEM',
          userId ?? null,
          `Cart checkout initialized with ${resolvedLines.length} line item(s) awaiting Pi payment verification.`
        );

        for (const line of resolvedLines) {
          db.prepare(
            `INSERT INTO order_items (id, order_id, item_type, item_id, title, quantity, unit_price_stroops, line_total_stroops)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          ).run(
            `oit_${crypto.randomUUID().replace(/-/g, '')}`,
            orderId,
            line.listingType,
            line.listingId,
            line.title,
            line.quantity,
            line.unitPriceStroops,
            line.lineGrossStroops
          );
          if (line.listingType === 'PRODUCT') {
            db.prepare(
              `INSERT INTO inventory_reservations (id, order_id, product_id, quantity, status, expires_at)
               VALUES (?, ?, ?, ?, 'RESERVED', datetime('now', '+30 minutes'))`
            ).run(`irv_${crypto.randomUUID().replace(/-/g, '')}`, orderId, line.listingId, line.quantity);
          }
        }

        writeAuditLog(db, {
          actorUserId: userId,
          actorRole: req.auth?.role,
          action: 'CART_ORDER_CREATED',
          entityType: 'order',
          entityId: orderId,
          metadata: { itemCount: resolvedLines.length, totalStroops: netBeforeFeeStroops },
          ipAddress: req.ip,
        });

        const summaryTitle =
          resolvedLines.length === 1
            ? resolvedLines[0].title
            : `${resolvedLines[0].title} + ${resolvedLines.length - 1} more item${resolvedLines.length - 1 === 1 ? '' : 's'}`;

        createdOrders.push({
          id: orderId,
          orderReference,
          externalOrderId: null,
          itemTitle: summaryTitle,
          quantity: totalQty,
          subtotalPi: stroopsToPi(subtotalStroops),
          discountPi: stroopsToPi(discountStroops),
          totalPi: stroopsToPi(netBeforeFeeStroops),
          totalStroops: netBeforeFeeStroops,
          serviceFeePi: commission.feePi,
          netSellerPi: commission.netSellerPi,
          effectiveRateBps: commission.effectiveRateBps,
          status: 'AWAITING_PAYMENT',
          lifecycleStage: OrderLifecycleStage.AWAITING_PAYMENT,
          guestCheckoutToken,
          items: resolvedLines,
          merchant: {
            id: String(merchant.id),
            business_name: String(merchant.business_name),
            verification_status: String(merchant.verification_status),
            country: String(merchant.country),
            support_email: String(merchant.support_email),
          },
        });
      }

      for (const ci of allItems) {
        db.prepare('DELETE FROM cart_items WHERE id = ?').run(String(ci.id));
      }
      const remaining = db.prepare('SELECT COUNT(*) as cnt FROM cart_items WHERE cart_id = ?').get(cartId) as { cnt: number };
      if (remaining.cnt === 0) {
        db.prepare("UPDATE shopping_carts SET status = 'CHECKED_OUT', updated_at = datetime('now') WHERE id = ?").run(cartId);
      }

      const responseBody = {
        order: createdOrders[0],
        orders: createdOrders,
        multiMerchant: createdOrders.length > 1,
      };
      if (scopedIdempotencyKey) {
        db.prepare(
          `INSERT INTO idempotency_keys (idempotency_key, scope, response_status, response_body_json)
           VALUES (?, 'commerce.cart.checkout', 201, ?)`
        ).run(scopedIdempotencyKey, JSON.stringify(responseBody));
      }
      return responseBody;
    });

    try {
      return res.status(201).json(tx());
    } catch (err) {
      if (err instanceof CheckoutConflictError) {
        return res.status(err.statusCode).json({ error: err.code, message: err.message });
      }
      throw err;
    }
  });

  router.post('/orders', (req, res) => {
    const schema = z.object({
      listingType: z.enum(['PRODUCT', 'SERVICE', 'EXTERNAL_CART']),
      listingId: z.string().optional(),
      quantity: z.number().int().min(1).max(10000).default(1),
      buyerEmail: z.string().trim().email().optional().or(z.literal('')),
      shippingAddress: ShippingAddressSchema.optional(),
      externalOrderId: z.string().max(120).optional(),
      externalAmountPi: z.union([z.string(), z.number()]).optional(),
      externalTitle: z.string().max(200).optional(),
      storeId: z.string().optional(),
      sourcePlatform: z.string().max(40).default('DIRECT_WEB'),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });

    const d = parsed.data;
    const resolvedBuyerEmail =
      (d.buyerEmail ? d.buyerEmail.trim().toLowerCase() : '') ||
      (req.auth?.authType === 'SESSION' && req.auth.email ? req.auth.email.trim().toLowerCase() : '');
    if (!resolvedBuyerEmail && (!req.auth || req.auth.authType !== 'SESSION')) {
      return res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: 'Buyer email is required for guest or external checkout orders.',
      });
    }

    const rawIdemKey =
      typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'].trim() : '';
    let scopedIdempotencyKey: string | null = null;
    if (rawIdemKey) {
      if (rawIdemKey.length < 8 || rawIdemKey.length > 128) {
        return res.status(400).json({
          error: 'VALIDATION_ERROR',
          message: 'Idempotency-Key header must be between 8 and 128 characters.',
        });
      }
      const callerScope =
        req.auth?.authType === 'API_KEY' && req.auth.merchantId
          ? `api:${authScopeId(req)}`
          : req.auth?.authType === 'SESSION' && req.auth.userId
            ? `user:${req.auth.userId}`
            : `guest:${resolvedBuyerEmail}`;
      scopedIdempotencyKey = `order_create:${callerScope}:${rawIdemKey}`;

      const existingIdem = db
        .prepare('SELECT response_status, response_body_json FROM idempotency_keys WHERE idempotency_key = ?')
        .get(scopedIdempotencyKey) as { response_status: number; response_body_json: string } | undefined;
      if (existingIdem) {
        res.setHeader('X-Idempotent-Replay', 'true');
        return res.status(existingIdem.response_status).json(JSON.parse(existingIdem.response_body_json));
      }
    }
    let merchantId = '';
    let planTier = PlanTier.FREE;
    let customFeeBps: number | null = null;
    let subtotalStroops = 0;
    let discountStroops = 0;
    let unitPriceStroops = 0;
    let itemTitle = '';

    if (d.listingType === 'EXTERNAL_CART') {
      if (!req.auth || req.auth.authType !== 'API_KEY' || !req.auth.merchantId) {
        return res.status(401).json({
          error: 'MERCHANT_API_KEY_REQUIRED',
          message: 'External cart orders require authenticated merchant API key authorization.',
        });
      }
      if (!d.externalAmountPi || !d.externalTitle) {
        return res.status(400).json({ error: 'EXTERNAL_ORDER_DETAILS_REQUIRED' });
      }
      merchantId = req.auth.merchantId;
      const merch = db.prepare('SELECT plan_tier, custom_fee_bps, verification_status FROM merchants WHERE id = ?').get(merchantId) as
        | { plan_tier: PlanTier; custom_fee_bps: number | null; verification_status: string }
        | undefined;
      if (!merch) return res.status(404).json({ error: 'MERCHANT_NOT_FOUND' });
      if (merch.verification_status === 'SUSPENDED' || merch.verification_status === 'REJECTED') {
        return res.status(403).json({
          error: 'MERCHANT_UNAVAILABLE',
          message: 'This merchant account is currently suspended or unavailable.',
        });
      }
      planTier = merch.plan_tier;
      customFeeBps = merch.custom_fee_bps;
      unitPriceStroops = piToStroops(d.externalAmountPi);
      subtotalStroops = unitPriceStroops * d.quantity;
      itemTitle = d.externalTitle;
    } else if (d.listingType === 'PRODUCT') {
      if (!d.listingId) return res.status(400).json({ error: 'LISTING_ID_REQUIRED' });
      const prod = db
        .prepare(
          `SELECT p.*, i.quantity_available, m.plan_tier, m.custom_fee_bps, m.verification_status
           FROM products p
           JOIN inventory i ON i.product_id = p.id
           JOIN merchants m ON m.id = p.merchant_id
           WHERE p.id = ? AND p.is_active = 1`
        )
        .get(d.listingId) as Record<string, unknown> | undefined;

      if (!prod) return res.status(404).json({ error: 'PRODUCT_NOT_FOUND' });
      if (prod.verification_status === 'SUSPENDED' || prod.verification_status === 'REJECTED') {
        return res.status(403).json({
          error: 'MERCHANT_UNAVAILABLE',
          message: 'This merchant account is currently suspended or unavailable.',
        });
      }
      if (Number(prod.quantity_available) < d.quantity) {
        return res.status(409).json({ error: 'INSUFFICIENT_INVENTORY', message: 'Requested quantity exceeds available inventory' });
      }

      merchantId = String(prod.merchant_id);
      planTier = prod.plan_tier as PlanTier;
      customFeeBps = prod.custom_fee_bps ? Number(prod.custom_fee_bps) : null;
      unitPriceStroops = Number(prod.price_stroops);
      subtotalStroops = unitPriceStroops * d.quantity;
      const discountBps = Number(prod.discount_bps || 0);
      discountStroops = discountBps > 0 ? multiplyBpsStroops(subtotalStroops, discountBps) : 0;
      itemTitle = String(prod.title);
    } else {
      if (!d.listingId) return res.status(400).json({ error: 'LISTING_ID_REQUIRED' });
      const srv = db
        .prepare(
          `SELECT s.*, m.plan_tier, m.custom_fee_bps, m.verification_status
           FROM services s
           JOIN merchants m ON m.id = s.merchant_id
           WHERE s.id = ? AND s.is_active = 1`
        )
        .get(d.listingId) as Record<string, unknown> | undefined;

      if (!srv) return res.status(404).json({ error: 'SERVICE_NOT_FOUND' });
      if (srv.verification_status === 'SUSPENDED' || srv.verification_status === 'REJECTED') {
        return res.status(403).json({
          error: 'MERCHANT_UNAVAILABLE',
          message: 'This merchant account is currently suspended or unavailable.',
        });
      }

      merchantId = String(srv.merchant_id);
      planTier = srv.plan_tier as PlanTier;
      customFeeBps = srv.custom_fee_bps ? Number(srv.custom_fee_bps) : null;
      unitPriceStroops = Number(srv.rate_stroops);
      subtotalStroops = unitPriceStroops * d.quantity;
      itemTitle = String(srv.title);
    }

    const netBeforeFeeStroops = Math.max(1, subStroops(subtotalStroops, discountStroops));
    const commission = calculateCommission({
      grossStroops: netBeforeFeeStroops,
      planTier,
      merchantOverride: customFeeBps !== null ? { feePercentageBps: customFeeBps } : undefined,
    });

    const orderId = `ord_${crypto.randomUUID().replace(/-/g, '')}`;
    const orderReference = `PTC-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

    const merchantInfo = db
      .prepare('SELECT id, business_name, verification_status, country, support_email FROM merchants WHERE id = ?')
      .get(merchantId);

    const guestCheckoutToken = createGuestCheckoutToken(orderId, merchantId, getSessionSecret());

    const responseBody = {
      order: {
        id: orderId,
        orderReference,
        externalOrderId: d.externalOrderId ?? null,
        itemTitle,
        quantity: d.quantity,
        subtotalPi: stroopsToPi(subtotalStroops),
        discountPi: stroopsToPi(discountStroops),
        totalPi: stroopsToPi(netBeforeFeeStroops),
        totalStroops: netBeforeFeeStroops,
        serviceFeePi: commission.feePi,
        netSellerPi: commission.netSellerPi,
        effectiveRateBps: commission.effectiveRateBps,
        status: 'AWAITING_PAYMENT',
        lifecycleStage: OrderLifecycleStage.AWAITING_PAYMENT,
        guestCheckoutToken,
        merchant: merchantInfo,
      },
    };

    const tx = db.transaction(() => {

      db.prepare(
        `INSERT INTO orders (id, order_reference, external_order_id, merchant_id, store_id, buyer_user_id, buyer_email, subtotal_stroops, discount_stroops, service_fee_stroops, total_stroops, status, source_platform)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'AWAITING_PAYMENT', ?)`
      ).run(
        orderId,
        orderReference,
        d.externalOrderId ?? null,
        merchantId,
        d.storeId ?? null,
        req.auth?.userId ?? null,
        resolvedBuyerEmail || '',
        subtotalStroops,
        discountStroops,
        commission.feeStroops,
        netBeforeFeeStroops,
        d.sourcePlatform
      );

      db.prepare(
        `INSERT INTO order_items (id, order_id, item_type, item_id, title, quantity, unit_price_stroops, line_total_stroops)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        `oit_${crypto.randomUUID().replace(/-/g, '')}`,
        orderId,
        d.listingType === 'EXTERNAL_CART' ? 'EXTERNAL_CART_ITEM' : d.listingType,
        d.listingId ?? null,
        itemTitle,
        d.quantity,
        unitPriceStroops,
        subtotalStroops
      );

      try {
        if (d.shippingAddress) {
          db.prepare("UPDATE orders SET lifecycle_stage = 'AWAITING_PAYMENT', shipping_address_json = ? WHERE id = ?").run(
            JSON.stringify(d.shippingAddress),
            orderId
          );
        }
        db.prepare(
          `INSERT INTO order_timeline_events (id, order_id, stage, actor_type, actor_user_id, title, description)
           VALUES (?, ?, 'AWAITING_PAYMENT', ?, ?, 'Order Created', ?)`
        ).run(
          `ote_${crypto.randomUUID().replace(/-/g, '')}`,
          orderId,
          req.auth?.userId ? 'BUYER' : 'SYSTEM',
          req.auth?.userId ?? null,
          `Order ${orderReference} initialized for ${itemTitle}.`
        );
      } catch (extErr) {
        if (!isMissingSchemaError(extErr)) throw extErr;
      }

      if (scopedIdempotencyKey) {
        db.prepare(
          `INSERT INTO idempotency_keys (idempotency_key, scope, response_status, response_body_json)
           VALUES (?, 'commerce.order.create', 201, ?)`
        ).run(scopedIdempotencyKey, JSON.stringify(responseBody));
      }

      writeAuditLog(db, {
        actorUserId: req.auth?.userId,
        actorRole: req.auth?.role,
        action: 'ORDER_CREATED',
        entityType: 'order',
        entityId: orderId,
        metadata: { totalStroops: netBeforeFeeStroops, feeStroops: commission.feeStroops },
        ipAddress: req.ip,
      });
    });

    try {
      tx();
    } catch (err) {
      if ((err as Error).message === 'INSUFFICIENT_INVENTORY') {
        return res.status(409).json({ error: 'INSUFFICIENT_INVENTORY', message: 'Requested quantity exceeds available inventory' });
      }
      if (scopedIdempotencyKey) {
        const raced = db
          .prepare('SELECT response_status, response_body_json FROM idempotency_keys WHERE idempotency_key = ?')
          .get(scopedIdempotencyKey) as { response_status: number; response_body_json: string } | undefined;
        if (raced) {
          res.setHeader('X-Idempotent-Replay', 'true');
          return res.status(raced.response_status).json(JSON.parse(raced.response_body_json));
        }
      }
      throw err;
    }

    return res.status(201).json(responseBody);
  });

  router.get('/orders/:id', (req, res) => {
    const rawGuestToken =
      (typeof req.headers['x-guest-checkout-token'] === 'string'
        ? req.headers['x-guest-checkout-token'].trim()
        : '') ||
      (typeof req.query.guestCheckoutToken === 'string'
        ? req.query.guestCheckoutToken.trim()
        : '');

    const inspectedGuest = rawGuestToken
      ? inspectAndVerifyGuestCheckoutToken(rawGuestToken, getSessionSecret())
      : { valid: false as const };

    if (!inspectedGuest.valid && !req.auth) {
      if (req.sessionAuthError === 'AUTH_SERVICE_UNAVAILABLE') {
        return res.status(503).json({
          error: 'AUTH_SERVICE_UNAVAILABLE',
          message: 'Unable to verify session right now. Please retry shortly.',
        });
      }
      if (rawGuestToken) {
        return res.status(401).json({
          error: 'INVALID_CHECKOUT_TOKEN',
          message: 'Guest checkout token is invalid or expired.',
        });
      }
      if (req.sessionAuthError === 'SESSION_IDLE_EXPIRED') {
        return res.status(401).json({
          error: 'SESSION_IDLE_EXPIRED',
          message: 'Your session expired due to inactivity. Please sign in again.',
        });
      }
      return res.status(401).json({
        error: 'AUTHENTICATION_OR_CHECKOUT_TOKEN_REQUIRED',
        message: 'Sign in or provide a valid guest checkout token to view order details.',
      });
    }

    const order = db
      .prepare(
        `SELECT o.*, m.business_name, m.verification_status, m.country, m.support_email
         FROM orders o
         JOIN merchants m ON m.id = o.merchant_id
         WHERE o.id = ? OR o.order_reference = ?`
      )
      .get(req.params.id, req.params.id) as Record<string, unknown> | undefined;

    if (!order) {
      if (!req.auth) {
        return res.status(401).json({
          error: 'INVALID_CHECKOUT_TOKEN',
          message: 'Guest checkout token is invalid or does not match this order.',
        });
      }
      if (req.auth.role === UserRole.ADMIN || req.auth.role === UserRole.SUPER_ADMIN) {
        return res.status(404).json({ error: 'ORDER_NOT_FOUND' });
      }
      return res.status(403).json({
        error: 'FORBIDDEN',
        message: 'You do not have permission to view this order.',
      });
    }

    const guestCheck = inspectedGuest.valid
      ? verifyGuestCheckoutToken(rawGuestToken, String(order.id), getSessionSecret())
      : { valid: false };

    const isAuthorizedDetailViewer =
      guestCheck.valid ||
      (Boolean(req.auth) &&
        (req.auth!.role === UserRole.ADMIN ||
          req.auth!.role === UserRole.SUPER_ADMIN ||
          (req.auth!.merchantId && req.auth!.merchantId === String(order.merchant_id)) ||
          (order.buyer_user_id && req.auth!.userId === String(order.buyer_user_id)) ||
          (!order.buyer_user_id &&
            order.buyer_email &&
            req.auth!.email &&
            String(order.buyer_email).toLowerCase() === req.auth!.email.toLowerCase())));

    if (!isAuthorizedDetailViewer) {
      if (!req.auth) {
        return res.status(401).json({
          error: 'INVALID_CHECKOUT_TOKEN',
          message: 'Guest checkout token is invalid or does not match this order.',
        });
      }
      return res.status(403).json({
        error: 'FORBIDDEN',
        message: 'You do not have permission to view this order.',
      });
    }

    const items = db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(String(order.id));
    const payment = db.prepare('SELECT * FROM payments WHERE order_id = ? ORDER BY created_at DESC LIMIT 1').get(String(order.id)) as Record<string, unknown> | undefined;
    let sellerPayout: Record<string, unknown> | undefined;
    let shipment: Record<string, unknown> | undefined;
    let timeline: Array<Record<string, unknown>> = [];
    let returns: Array<Record<string, unknown>> = [];
    try {
      sellerPayout = db.prepare('SELECT * FROM seller_payouts WHERE order_id = ? LIMIT 1').get(String(order.id)) as Record<string, unknown> | undefined;
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }
    try {
      shipment = db.prepare('SELECT * FROM order_shipments WHERE order_id = ? LIMIT 1').get(String(order.id)) as Record<string, unknown> | undefined;
      timeline = db.prepare('SELECT * FROM order_timeline_events WHERE order_id = ? ORDER BY created_at ASC').all(String(order.id)) as Array<Record<string, unknown>>;
      returns = db.prepare('SELECT * FROM return_requests WHERE order_id = ? ORDER BY created_at DESC').all(String(order.id)) as Array<Record<string, unknown>>;
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }

    const lifecycleStage = normalizeLifecycleStage(
      order.lifecycle_stage ? String(order.lifecycle_stage) : undefined,
      String(order.status)
    );

    return res.json({
      order: {
        ...order,
        lifecycleStage,
        lifecycleLabel: STAGE_LABELS[lifecycleStage],
        shippingAddress: safeJsonParse(order.shipping_address_json, null),
        subtotalPi: stroopsToPi(Number(order.subtotal_stroops)),
        discountPi: stroopsToPi(Number(order.discount_stroops)),
        serviceFeePi: stroopsToPi(Number(order.service_fee_stroops)),
        totalPi: stroopsToPi(Number(order.total_stroops)),
      },
      items,
      payment: payment
        ? {
            ...payment,
            amountPi: stroopsToPi(Number(payment.amount_stroops)),
          }
        : null,
      sellerPayout: sellerPayout
        ? {
            ...sellerPayout,
            grossPi: stroopsToPi(Number(sellerPayout.gross_stroops || 0)),
            commissionPi: stroopsToPi(Number(sellerPayout.commission_stroops || 0)),
            netPayoutPi: stroopsToPi(Number(sellerPayout.net_payout_stroops || 0)),
          }
        : null,
      shipment: shipment || null,
      timeline,
      returns,
    });
  });

  router.post('/orders/:id/returns', requireAuth, (req, res) => {
    const parsed = z
      .object({
        reasonCategory: z.enum(['DAMAGED', 'NOT_AS_DESCRIBED', 'MISSING_ITEMS', 'WRONG_ITEM', 'CHANGED_MIND', 'OTHER']),
        description: z.string().trim().min(10).max(2000),
        evidenceRef: z.string().trim().max(500).optional(),
      })
      .safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });

    if (parsed.data.evidenceRef) {
      const safeRef = isSafeEvidenceRefOrUrl(parsed.data.evidenceRef);
      if (!safeRef.valid) {
        return res.status(400).json({ error: 'UNSAFE_EVIDENCE_REFERENCE', message: safeRef.reason });
      }
    }

    const order = db
      .prepare('SELECT o.*, m.user_id as merchant_owner_user_id FROM orders o JOIN merchants m ON m.id = o.merchant_id WHERE o.id = ? OR o.order_reference = ?')
      .get(req.params.id, req.params.id) as Record<string, unknown> | undefined;
    if (!order) return res.status(404).json({ error: 'ORDER_NOT_FOUND' });

    const isOwner =
      (order.buyer_user_id && String(order.buyer_user_id) === req.auth!.userId) ||
      (order.buyer_email && req.auth!.email && String(order.buyer_email).toLowerCase() === req.auth!.email.toLowerCase());
    if (!isOwner) {
      return res.status(403).json({ error: 'FORBIDDEN', message: 'Only the buyer may request a return for this order.' });
    }

    const payment = db
      .prepare('SELECT id, status, completed_at FROM payments WHERE order_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(String(order.id)) as { id: string; status: string; completed_at: string | null } | undefined;

    const currentStage = normalizeLifecycleStage(
      order.lifecycle_stage ? String(order.lifecycle_stage) : undefined,
      String(order.status)
    );
    const eligibility = isOrderEligibleForReturn({
      lifecycleStage: currentStage,
      paymentStatus: payment?.status,
      deliveredAt: order.delivered_at ? String(order.delivered_at) : null,
      completedAt: payment?.completed_at || null,
    });
    if (!eligibility.eligible) {
      return res.status(400).json({ error: 'RETURN_NOT_ELIGIBLE', message: eligibility.reason });
    }

    const transition = validateLifecycleTransition(
      currentStage,
      OrderLifecycleStage.RETURN_REQUESTED,
      UserRole.BUYER
    );
    if (!transition.valid) {
      return res.status(400).json({ error: 'INVALID_LIFECYCLE_TRANSITION', message: transition.reason });
    }

    const existingActive = db
      .prepare("SELECT id FROM return_requests WHERE order_id = ? AND status IN ('REQUESTED', 'APPROVED', 'RETURNED')")
      .get(String(order.id));
    if (existingActive) {
      return res.status(409).json({ error: 'RETURN_ALREADY_ACTIVE', message: 'An active return request already exists for this order.' });
    }

    const returnId = `ret_${crypto.randomUUID().replace(/-/g, '')}`;
    const evidence = parsed.data.evidenceRef ? [sanitizeHttpsImageUrl(parsed.data.evidenceRef) || parsed.data.evidenceRef] : [];
    const legacyStatus = mapLifecycleStageToLegacyOrderStatus(OrderLifecycleStage.RETURN_REQUESTED);

    db.transaction(() => {
      db.prepare(
        `INSERT INTO return_requests (id, order_id, payment_id, merchant_id, buyer_user_id, reason_category, description, evidence_json, eligibility_status, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'REQUESTED')`
      ).run(
        returnId,
        String(order.id),
        payment?.id ?? null,
        String(order.merchant_id),
        req.auth!.userId,
        parsed.data.reasonCategory,
        parsed.data.description,
        JSON.stringify(evidence),
        eligibility.eligibilityStatus
      );
      db.prepare("UPDATE orders SET lifecycle_stage = 'RETURN_REQUESTED', status = ?, updated_at = datetime('now') WHERE id = ?").run(
        legacyStatus,
        String(order.id)
      );
      db.prepare(
        `INSERT INTO order_timeline_events (id, order_id, stage, actor_type, actor_user_id, title, description)
         VALUES (?, ?, 'RETURN_REQUESTED', 'BUYER', ?, 'Return Requested', ?)`
      ).run(
        `ote_${crypto.randomUUID().replace(/-/g, '')}`,
        String(order.id),
        req.auth!.userId,
        `Reason: ${parsed.data.reasonCategory} — ${parsed.data.description.slice(0, 180)}`
      );
      db.prepare("INSERT INTO notifications (id, user_id, category, title, body) VALUES (?, ?, 'ORDER_RETURN', ?, ?)").run(
        `ntf_${crypto.randomUUID().replace(/-/g, '')}`,
        String(order.merchant_owner_user_id),
        `Return Request · ${String(order.order_reference)}`,
        `Buyer submitted a return request (${parsed.data.reasonCategory}). Review in Merchant Portal -> Orders.`
      );
      writeAuditLog(db, {
        actorUserId: req.auth!.userId,
        actorRole: req.auth!.role,
        action: 'RETURN_REQUESTED',
        entityType: 'return_request',
        entityId: returnId,
        metadata: { orderId: String(order.id), reasonCategory: parsed.data.reasonCategory },
        ipAddress: req.ip,
      });
    })();

    return res.status(201).json({
      returnRequest: {
        id: returnId,
        orderId: String(order.id),
        status: 'REQUESTED',
        eligibilityStatus: eligibility.eligibilityStatus,
        reasonCategory: parsed.data.reasonCategory,
      },
    });
  });

  router.get('/invoices/me', requireAuth, (req, res) => {
    const rows = db
      .prepare(
        `SELECT o.*, m.id as m_id, m.business_name, m.verification_status, m.country, m.support_email,
                m.plan_tier, m.custom_fee_bps,
                (SELECT oi.title FROM order_items oi WHERE oi.order_id = o.id LIMIT 1) as item_title,
                (SELECT oi.quantity FROM order_items oi WHERE oi.order_id = o.id LIMIT 1) as item_quantity
         FROM orders o
         JOIN merchants m ON m.id = o.merchant_id
         WHERE o.status = 'AWAITING_PAYMENT'
           AND o.source_platform IN ('RECURRING_SUBSCRIPTION', 'MERCHANT_QUICK_SEND')
           AND (o.buyer_user_id = ? OR (? != '' AND LOWER(o.buyer_email) = LOWER(?)))
         ORDER BY o.created_at DESC
         LIMIT 25`
      )
      .all(req.auth!.userId, req.auth!.email || '', req.auth!.email || '') as Array<Record<string, unknown>>;

    return res.json({
      invoices: rows.map((r) => {
        const totalStroops = Number(r.total_stroops);
        const feeStroops = Number(r.service_fee_stroops);
        const netSellerStroops = Math.max(0, totalStroops - feeStroops);
        const effectiveRateBps = totalStroops > 0 ? Math.round((feeStroops * 10000) / totalStroops) : 0;
        return {
          id: String(r.id),
          orderReference: String(r.order_reference),
          itemTitle: String(r.item_title || `Invoice ${String(r.order_reference)}`),
          quantity: Number(r.item_quantity || 1),
          subtotalPi: stroopsToPi(Number(r.subtotal_stroops)),
          discountPi: stroopsToPi(Number(r.discount_stroops)),
          totalPi: stroopsToPi(totalStroops),
          serviceFeePi: stroopsToPi(feeStroops),
          netSellerPi: stroopsToPi(netSellerStroops),
          effectiveRateBps,
          sourcePlatform: String(r.source_platform),
          createdAt: String(r.created_at),
          merchant: {
            id: String(r.m_id),
            business_name: String(r.business_name),
            verification_status: String(r.verification_status),
            country: String(r.country),
            support_email: String(r.support_email),
          },
        };
      }),
    });
  });

  return router;
}

function authScopeId(req: { auth?: { merchantId?: string } }): string {
  return req.auth?.merchantId || 'unknown';
}
