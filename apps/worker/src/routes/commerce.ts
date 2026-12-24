import { Hono } from 'hono';
import { z } from 'zod';
import { matchPurchaseRequestToListings } from '../../../../packages/matching-engine/src/matcher.ts';
import { calculateCommission } from '../../../../packages/payment-core/src/commission-engine.ts';
import {
  addStroops,
  multiplyBpsStroops,
  piToStroops,
  stroopsToPi,
  subStroops,
} from '../../../../packages/payment-core/src/decimal-money.ts';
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
  createGuestCheckoutTokenAsync,
  generateId,
  generateOpaqueToken,
  inspectAndVerifyGuestCheckoutTokenAsync,
  isSafeEvidenceRefOrUrl,
  verifyGuestCheckoutTokenAsync,
} from '../crypto.ts';
import { buildAuditInsertStatement, getClientIp, requireAuth, requireRole } from '../security.ts';
import type { WorkerEnv, WorkerVariables } from '../types.ts';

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

async function buildWorkerCartSummary(db: D1Database, cartId: string | null) {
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

  const rawItems = await db
    .prepare(
      `SELECT ci.*, m.business_name
       FROM cart_items ci
       JOIN merchants m ON m.id = ci.merchant_id
       WHERE ci.cart_id = ?
       ORDER BY ci.added_at ASC`
    )
    .bind(cartId)
    .all<Record<string, unknown>>();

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

  for (const row of rawItems.results || []) {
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
      const prod = await db
        .prepare(
          `SELECT p.*, i.quantity_available
           FROM products p
           JOIN inventory i ON i.product_id = p.id
           WHERE p.id = ?`
        )
        .bind(listingId)
        .first<Record<string, unknown>>();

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
          const variants = safeJsonParse<Array<{ sku?: string; pricePi?: string; stock?: number }>>(
            prod.variants_json,
            []
          );
          const matchedVariant = variants.find((v) => v.sku === String(row.variant_sku));
          if (matchedVariant?.pricePi) {
            try {
              unitStroops = piToStroops(matchedVariant.pricePi);
            } catch {
              // Keep base price if variant price invalid
            }
          }
        }
      }
    } else {
      const srv = await db
        .prepare('SELECT * FROM services WHERE id = ?')
        .bind(listingId)
        .first<Record<string, unknown>>();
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

async function resolveActiveCart(
  db: D1Database,
  userId: string | undefined,
  guestSessionId: string | undefined,
  createIfMissing: boolean
): Promise<string | null> {
  if (userId) {
    const existing = await db
      .prepare("SELECT id FROM shopping_carts WHERE user_id = ? AND status = 'ACTIVE' ORDER BY updated_at DESC LIMIT 1")
      .bind(userId)
      .first<{ id: string }>();

    if (guestSessionId && guestSessionId.length >= 12 && guestSessionId.length <= 128) {
      const guestCart = await db
        .prepare("SELECT id FROM shopping_carts WHERE guest_session_id = ? AND user_id IS NULL AND status = 'ACTIVE' ORDER BY updated_at DESC LIMIT 1")
        .bind(guestSessionId)
        .first<{ id: string }>();
      if (guestCart) {
        if (!existing) {
          await db
            .prepare("UPDATE shopping_carts SET user_id = ?, updated_at = datetime('now') WHERE id = ? AND user_id IS NULL")
            .bind(userId, guestCart.id)
            .run();
          return guestCart.id;
        }
        const guestItems = await db
          .prepare('SELECT id, listing_type, listing_id, variant_sku, quantity FROM cart_items WHERE cart_id = ?')
          .bind(guestCart.id)
          .all<{ id: string; listing_type: string; listing_id: string; variant_sku: string | null; quantity: number }>();
        for (const gi of guestItems.results || []) {
          const existingLine = await db
            .prepare(
              `SELECT id FROM cart_items
               WHERE cart_id = ? AND listing_type = ? AND listing_id = ?
                 AND COALESCE(variant_sku, '') = COALESCE(?, '')`
            )
            .bind(existing.id, gi.listing_type, gi.listing_id, gi.variant_sku || '')
            .first<{ id: string }>();
          if (existingLine) {
            await db
              .prepare("UPDATE cart_items SET quantity = quantity + ?, updated_at = datetime('now') WHERE id = ?")
              .bind(gi.quantity, existingLine.id)
              .run();
          } else {
            await db
              .prepare("UPDATE cart_items SET cart_id = ?, updated_at = datetime('now') WHERE id = ?")
              .bind(existing.id, gi.id)
              .run();
          }
        }
        await db
          .prepare("UPDATE shopping_carts SET status = 'ABANDONED', updated_at = datetime('now') WHERE id = ?")
          .bind(guestCart.id)
          .run();
        return existing.id;
      }
    }

    if (existing) return existing.id;
    if (!createIfMissing) return null;
    const cartId = generateId('crt');
    await db
      .prepare("INSERT INTO shopping_carts (id, user_id, guest_session_id, status) VALUES (?, ?, ?, 'ACTIVE')")
      .bind(cartId, userId, guestSessionId || null)
      .run();
    return cartId;
  }

  if (guestSessionId && guestSessionId.length >= 12 && guestSessionId.length <= 128) {
    const existing = await db
      .prepare("SELECT id FROM shopping_carts WHERE guest_session_id = ? AND status = 'ACTIVE' ORDER BY updated_at DESC LIMIT 1")
      .bind(guestSessionId)
      .first<{ id: string }>();
    if (existing) return existing.id;
    if (!createIfMissing) return null;
    const cartId = generateId('crt');
    await db
      .prepare("INSERT INTO shopping_carts (id, user_id, guest_session_id, status) VALUES (?, NULL, ?, 'ACTIVE')")
      .bind(cartId, guestSessionId)
      .run();
    return cartId;
  }

  return null;
}

export function createCommerceRoutes() {
  const app = new Hono<{ Bindings: WorkerEnv; Variables: WorkerVariables }>();

  app.get('/public-metrics', async (c) => {
    const kv = c.env.KV_STORE;
    const cacheKey = 'cache:public_metrics:v1';
    if (kv) {
      try {
        const cached = await kv.get(cacheKey);
        if (cached) return c.json(JSON.parse(cached) as Record<string, unknown>);
      } catch {
        // Ignore cache error
      }
    }

    const db = c.env.DB;
    const [merchants, stores, products, services, payments] = await Promise.all([
      db
        .prepare("SELECT COUNT(*) as total, SUM(CASE WHEN verification_status = 'VERIFIED' THEN 1 ELSE 0 END) as verified FROM merchants")
        .first<{ total: number; verified: number }>(),
      db.prepare("SELECT COUNT(*) as total FROM merchant_stores WHERE integration_status = 'CONNECTED'").first<{ total: number }>(),
      db.prepare('SELECT COUNT(*) as total FROM products WHERE is_active = 1').first<{ total: number }>(),
      db.prepare('SELECT COUNT(*) as total FROM services WHERE is_active = 1').first<{ total: number }>(),
      db
        .prepare("SELECT COUNT(*) as completed_count, COALESCE(SUM(amount_stroops), 0) as volume_stroops FROM payments WHERE status = 'COMPLETED'")
        .first<{ completed_count: number; volume_stroops: number }>(),
    ]);

    const payload = {
      merchantsRegistered: merchants?.total || 0,
      merchantsVerified: merchants?.verified || 0,
      connectedStores: stores?.total || 0,
      activeListings: (products?.total || 0) + (services?.total || 0),
      completedTransactions: payments?.completed_count || 0,
      completedVolumePi: stroopsToPi(payments?.volume_stroops || 0),
    };

    if (kv) {
      try {
        await kv.put(cacheKey, JSON.stringify(payload), { expirationTtl: 60 });
      } catch {
        // Ignore cache error
      }
    }

    return c.json(payload);
  });

  app.get('/categories', async (c) => {
    const res = await c.env.DB.prepare('SELECT id, slug, name, description FROM categories ORDER BY name ASC').all();
    return c.json({ categories: res.results || [] });
  });

  app.get('/listings', async (c) => {
    const categoryId = (c.req.query('categoryId') || '').trim() || null;
    const categorySlug = (c.req.query('category') || '').trim().toLowerCase() || null;
    const search = (c.req.query('q') || '').trim().toLowerCase();
    const availabilityFilter = (c.req.query('availability') || '').trim().toUpperCase() || null;
    const merchantIdFilter = (c.req.query('merchantId') || '').trim() || null;
    const db = c.env.DB;

    const [productsRes, servicesRes] = await Promise.all([
      db
        .prepare(
          `SELECT p.*, i.quantity_available, i.reserved_quantity, m.business_name, m.verification_status, m.reputation_avg_x100, m.country, m.plan_tier, c.name as category_name, c.slug as category_slug
           FROM products p
           JOIN inventory i ON i.product_id = p.id
           JOIN merchants m ON m.id = p.merchant_id
           JOIN categories c ON c.id = p.category_id
           WHERE p.is_active = 1 AND m.verification_status NOT IN ('SUSPENDED', 'REJECTED')
           ORDER BY p.created_at DESC`
        )
        .all<Record<string, unknown>>(),
      db
        .prepare(
          `SELECT s.*, m.business_name, m.verification_status, m.reputation_avg_x100, m.country, m.plan_tier, c.name as category_name, c.slug as category_slug
           FROM services s
           JOIN merchants m ON m.id = s.merchant_id
           JOIN categories c ON c.id = s.category_id
           WHERE s.is_active = 1 AND m.verification_status NOT IN ('SUSPENDED', 'REJECTED')
           ORDER BY s.created_at DESC`
        )
        .all<Record<string, unknown>>(),
    ]);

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

    const filteredProducts = (productsRes.results || [])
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

    const filteredServices = (servicesRes.results || [])
      .filter(
        (s) =>
          matchesCategory(s) &&
          (!search ||
            String(s.title).toLowerCase().includes(search) ||
            String(s.description).toLowerCase().includes(search))
      )
      .map((s) => ({
        ...s,
        listingType: 'SERVICE',
        pricePi: stroopsToPi(Number(s.rate_stroops)),
        availabilityStatus: AvailabilityStatus.IN_STOCK,
        variants: [],
        attributes: {},
      }));

    return c.json({
      products: filteredProducts,
      services: filteredServices,
    });
  });

  app.get('/listings/:id', async (c) => {
    const id = c.req.param('id');
    const db = c.env.DB;

    const prod = await db
      .prepare(
        `SELECT p.*, i.quantity_available, i.reserved_quantity, m.business_name, m.verification_status, m.reputation_avg_x100, m.country, m.plan_tier, m.support_email, c.name as category_name, c.slug as category_slug
         FROM products p
         JOIN inventory i ON i.product_id = p.id
         JOIN merchants m ON m.id = p.merchant_id
         JOIN categories c ON c.id = p.category_id
         WHERE p.id = ? AND p.is_active = 1 AND m.verification_status NOT IN ('SUSPENDED', 'REJECTED')`
      )
      .bind(id)
      .first<Record<string, unknown>>();

    if (prod) {
      const reviews = await db
        .prepare(
          `SELECT r.rating, r.comment, r.created_at, u.full_name as buyer_name
           FROM reviews r
           JOIN users u ON u.id = r.buyer_user_id
           WHERE r.merchant_id = ?
           ORDER BY r.created_at DESC
           LIMIT 5`
        )
        .bind(String(prod.merchant_id))
        .all();

      const qty = Number(prod.quantity_available || 0);
      const availabilityStatus =
        (prod.availability_status ? String(prod.availability_status) : '') ||
        deriveAvailabilityStatus(qty, Number(prod.is_active) === 1);

      return c.json({
        listing: {
          ...prod,
          listingType: 'PRODUCT',
          pricePi: stroopsToPi(Number(prod.price_stroops)),
          availabilityStatus,
          variants: safeJsonParse(prod.variants_json, []),
          attributes: safeJsonParse(prod.attributes_json, {}),
          sourceType: String(prod.source_type || 'MANUAL'),
        },
        reviews: reviews.results || [],
      });
    }

    const srv = await db
      .prepare(
        `SELECT s.*, m.business_name, m.verification_status, m.reputation_avg_x100, m.country, m.plan_tier, m.support_email, c.name as category_name, c.slug as category_slug
         FROM services s
         JOIN merchants m ON m.id = s.merchant_id
         JOIN categories c ON c.id = s.category_id
         WHERE s.id = ? AND s.is_active = 1 AND m.verification_status NOT IN ('SUSPENDED', 'REJECTED')`
      )
      .bind(id)
      .first<Record<string, unknown>>();

    if (srv) {
      return c.json({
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

    return c.json({ error: 'LISTING_NOT_FOUND' }, 404);
  });

  // =========================================================================
  // Persistent Shopping Cart API
  // =========================================================================
  app.get('/cart', async (c) => {
    const db = c.env.DB;
    const auth = c.get('auth');
    const guestSessionId = (c.req.header('x-cart-session') || '').trim() || undefined;
    try {
      const cartId = await resolveActiveCart(
        db,
        auth?.authType === 'SESSION' ? auth.userId : undefined,
        guestSessionId,
        false
      );
      const summary = await buildWorkerCartSummary(db, cartId);
      return c.json({ cart: summary });
    } catch (err) {
      if (isMissingSchemaError(err)) {
        return c.json({ cart: await buildWorkerCartSummary(db, null) });
      }
      throw err;
    }
  });

  app.post('/cart/items', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        listingType: z.enum(['PRODUCT', 'SERVICE']),
        listingId: z.string().min(4),
        variantSku: z.string().max(64).optional().nullable(),
        variantLabel: z.string().max(120).optional().nullable(),
        quantity: z.number().int().min(1).max(1000).default(1),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);

    const auth = c.get('auth');
    const userId = auth?.authType === 'SESSION' ? auth.userId : undefined;
    const guestSessionId = (c.req.header('x-cart-session') || '').trim() || undefined;

    if (!userId && (!guestSessionId || guestSessionId.length < 12)) {
      return c.json(
        {
          error: 'CART_SESSION_REQUIRED',
          message: 'Sign in or provide an X-Cart-Session identifier to persist cart items.',
        },
        400
      );
    }

    const db = c.env.DB;
    const d = parsed.data;
    let merchantId = '';

    if (d.listingType === 'PRODUCT') {
      const prod = await db
        .prepare(
          `SELECT p.id, p.merchant_id, i.quantity_available, m.verification_status
           FROM products p
           JOIN inventory i ON i.product_id = p.id
           JOIN merchants m ON m.id = p.merchant_id
           WHERE p.id = ? AND p.is_active = 1`
        )
        .bind(d.listingId)
        .first<{ id: string; merchant_id: string; quantity_available: number; verification_status: string }>();

      if (!prod) return c.json({ error: 'PRODUCT_NOT_FOUND' }, 404);
      if (prod.verification_status === 'SUSPENDED' || prod.verification_status === 'REJECTED') {
        return c.json({ error: 'MERCHANT_UNAVAILABLE' }, 403);
      }
      if (Number(prod.quantity_available) < d.quantity) {
        return c.json(
          { error: 'INSUFFICIENT_INVENTORY', message: 'Requested quantity exceeds available stock.' },
          409
        );
      }
      merchantId = prod.merchant_id;
    } else {
      const srv = await db
        .prepare(
          `SELECT s.id, s.merchant_id, m.verification_status
           FROM services s
           JOIN merchants m ON m.id = s.merchant_id
           WHERE s.id = ? AND s.is_active = 1`
        )
        .bind(d.listingId)
        .first<{ id: string; merchant_id: string; verification_status: string }>();
      if (!srv) return c.json({ error: 'SERVICE_NOT_FOUND' }, 404);
      if (srv.verification_status === 'SUSPENDED' || srv.verification_status === 'REJECTED') {
        return c.json({ error: 'MERCHANT_UNAVAILABLE' }, 403);
      }
      merchantId = srv.merchant_id;
    }

    const cartId = (await resolveActiveCart(db, userId, guestSessionId, true))!;
    const variantSku = d.variantSku ? d.variantSku.trim() : '';

    const existingItem = await db
      .prepare(
        `SELECT id, quantity FROM cart_items
         WHERE cart_id = ? AND listing_type = ? AND listing_id = ? AND COALESCE(variant_sku, '') = ?`
      )
      .bind(cartId, d.listingType, d.listingId, variantSku)
      .first<{ id: string; quantity: number }>();

    if (existingItem) {
      const nextQty = existingItem.quantity + d.quantity;
      if (d.listingType === 'PRODUCT') {
        const inv = await db
          .prepare('SELECT quantity_available FROM inventory WHERE product_id = ?')
          .bind(d.listingId)
          .first<{ quantity_available: number }>();
        if (Number(inv?.quantity_available || 0) < nextQty) {
          return c.json(
            { error: 'INSUFFICIENT_INVENTORY', message: 'Combined cart quantity exceeds available stock.' },
            409
          );
        }
      }
      await db
        .prepare("UPDATE cart_items SET quantity = ?, variant_label = COALESCE(?, variant_label), updated_at = datetime('now') WHERE id = ?")
        .bind(nextQty, d.variantLabel ?? null, existingItem.id)
        .run();
    } else {
      await db
        .prepare(
          `INSERT INTO cart_items (id, cart_id, listing_type, listing_id, merchant_id, variant_sku, variant_label, quantity)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          generateId('cit'),
          cartId,
          d.listingType,
          d.listingId,
          merchantId,
          variantSku || null,
          d.variantLabel ?? null,
          d.quantity
        )
        .run();
    }

    await db.prepare("UPDATE shopping_carts SET updated_at = datetime('now') WHERE id = ?").bind(cartId).run();
    return c.json({ cart: await buildWorkerCartSummary(db, cartId) }, 201);
  });

  app.patch('/cart/items/:itemId', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z.object({ quantity: z.number().int().min(0).max(1000) }).safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const auth = c.get('auth');
    const userId = auth?.authType === 'SESSION' ? auth.userId : undefined;
    const guestSessionId = (c.req.header('x-cart-session') || '').trim() || undefined;
    const db = c.env.DB;
    const cartId = await resolveActiveCart(db, userId, guestSessionId, false);
    if (!cartId) return c.json({ error: 'CART_NOT_FOUND' }, 404);

    const item = await db
      .prepare('SELECT * FROM cart_items WHERE id = ? AND cart_id = ?')
      .bind(c.req.param('itemId'), cartId)
      .first<{ id: string; listing_type: string; listing_id: string }>();
    if (!item) return c.json({ error: 'CART_ITEM_NOT_FOUND' }, 404);

    if (parsed.data.quantity === 0) {
      await db.prepare('DELETE FROM cart_items WHERE id = ?').bind(item.id).run();
    } else {
      if (item.listing_type === 'PRODUCT') {
        const inv = await db
          .prepare('SELECT quantity_available FROM inventory WHERE product_id = ?')
          .bind(item.listing_id)
          .first<{ quantity_available: number }>();
        if (Number(inv?.quantity_available || 0) < parsed.data.quantity) {
          return c.json(
            { error: 'INSUFFICIENT_INVENTORY', message: 'Requested quantity exceeds available stock.' },
            409
          );
        }
      }
      await db
        .prepare("UPDATE cart_items SET quantity = ?, updated_at = datetime('now') WHERE id = ?")
        .bind(parsed.data.quantity, item.id)
        .run();
    }

    return c.json({ cart: await buildWorkerCartSummary(db, cartId) });
  });

  app.delete('/cart/items/:itemId', async (c) => {
    const auth = c.get('auth');
    const userId = auth?.authType === 'SESSION' ? auth.userId : undefined;
    const guestSessionId = (c.req.header('x-cart-session') || '').trim() || undefined;
    const db = c.env.DB;
    const cartId = await resolveActiveCart(db, userId, guestSessionId, false);
    if (!cartId) return c.json({ error: 'CART_NOT_FOUND' }, 404);

    await db.prepare('DELETE FROM cart_items WHERE id = ? AND cart_id = ?').bind(c.req.param('itemId'), cartId).run();
    return c.json({ cart: await buildWorkerCartSummary(db, cartId) });
  });

  app.delete('/cart', async (c) => {
    const auth = c.get('auth');
    const userId = auth?.authType === 'SESSION' ? auth.userId : undefined;
    const guestSessionId = (c.req.header('x-cart-session') || '').trim() || undefined;
    const db = c.env.DB;
    const cartId = await resolveActiveCart(db, userId, guestSessionId, false);
    if (cartId) {
      await db.prepare('DELETE FROM cart_items WHERE cart_id = ?').bind(cartId).run();
    }
    return c.json({ cart: await buildWorkerCartSummary(db, cartId) });
  });

  app.get('/purchase-requests', async (c) => {
    const db = c.env.DB;
    const reqRes = await db
      .prepare(
        `SELECT pr.*, c.name as category_name
         FROM purchase_requests pr
         JOIN categories c ON c.id = pr.category_id
         WHERE pr.status != 'SPAM_FLAGGED'
         ORDER BY pr.created_at DESC
         LIMIT 50`
      )
      .all<Record<string, unknown>>();

    const requests = reqRes.results || [];
    const enriched = await Promise.all(
      requests.map(async (r) => {
        const [matchesRes, offersRes] = await Promise.all([
          db
            .prepare(
              `SELECT mt.*, m.business_name, m.verification_status
               FROM matches mt
               JOIN merchants m ON m.id = mt.merchant_id
               WHERE mt.purchase_request_id = ?
               ORDER BY mt.match_score DESC`
            )
            .bind(String(r.id))
            .all(),
          db
            .prepare(
              `SELECT so.*, m.business_name, m.verification_status
               FROM seller_offers so
               JOIN merchants m ON m.id = so.merchant_id
               WHERE so.purchase_request_id = ?
               ORDER BY so.offered_price_stroops ASC`
            )
            .bind(String(r.id))
            .all<Record<string, unknown>>(),
        ]);

        return {
          ...r,
          maxPricePi: stroopsToPi(Number(r.max_price_stroops)),
          matches: matchesRes.results || [],
          offers: (offersRes.results || []).map((o) => ({
            ...o,
            offeredPricePi: stroopsToPi(Number(o.offered_price_stroops)),
          })),
        };
      })
    );

    return c.json({ purchaseRequests: enriched });
  });

  app.post('/purchase-requests', requireAuth, async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        categoryId: z.string().min(2),
        title: z.string().min(4).max(160),
        specifications: z.string().min(10).max(2000),
        maxPricePi: z.union([z.string(), z.number()]),
        quantity: z.number().int().min(1).max(100_000).default(1),
        deliveryRegion: z.string().min(2).max(80).default('GLOBAL'),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);

    const db = c.env.DB;
    const auth = c.get('auth')!;
    const recentOpen = await db
      .prepare("SELECT COUNT(*) as cnt FROM purchase_requests WHERE buyer_user_id = ? AND created_at > datetime('now', '-1 hour')")
      .bind(auth.userId)
      .first<{ cnt: number }>();

    if ((recentOpen?.cnt || 0) >= 10) {
      return c.json({ error: 'SPAM_THROTTLE', message: 'Purchase request hourly limit reached' }, 429);
    }

    let maxPriceStroops: number;
    try {
      maxPriceStroops = piToStroops(parsed.data.maxPricePi);
    } catch (e) {
      return c.json({ error: 'INVALID_PI_AMOUNT', message: (e as Error).message }, 400);
    }

    const requestId = generateId('req');
    const [productRes, serviceRes] = await Promise.all([
      db
        .prepare(
          `SELECT p.id, p.merchant_id, p.category_id, p.title, p.description, p.price_stroops, p.delivery_regions_json,
                  i.quantity_available, m.verification_status, m.reputation_avg_x100
           FROM products p
           JOIN inventory i ON i.product_id = p.id
           JOIN merchants m ON m.id = p.merchant_id
           WHERE p.is_active = 1 AND m.verification_status NOT IN ('SUSPENDED', 'REJECTED')`
        )
        .all<Record<string, unknown>>(),
      db
        .prepare(
          `SELECT s.id, s.merchant_id, s.category_id, s.title, s.description, s.rate_stroops, s.delivery_regions_json,
                  m.verification_status, m.reputation_avg_x100
           FROM services s
           JOIN merchants m ON m.id = s.merchant_id
           WHERE s.is_active = 1 AND m.verification_status NOT IN ('SUSPENDED', 'REJECTED')`
        )
        .all<Record<string, unknown>>(),
    ]);

    const candidates = [
      ...(productRes.results || []).map((p) => ({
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
      ...(serviceRes.results || []).map((s) => ({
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

    const statements: D1PreparedStatement[] = [
      db
        .prepare(
          `INSERT INTO purchase_requests (id, buyer_user_id, category_id, title, specifications, max_price_stroops, quantity, delivery_region, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          requestId,
          auth.userId,
          parsed.data.categoryId,
          parsed.data.title,
          parsed.data.specifications,
          maxPriceStroops,
          parsed.data.quantity,
          parsed.data.deliveryRegion,
          matches.length > 0 ? 'MATCHED' : 'OPEN'
        ),
    ];

    for (const m of matches.slice(0, 10)) {
      statements.push(
        db
          .prepare(
            `INSERT INTO matches (id, purchase_request_id, merchant_id, listing_type, listing_id, match_score, reasons_json, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'SUGGESTED')`
          )
          .bind(
            generateId('mtc'),
            requestId,
            m.merchantId,
            m.listingType,
            m.listingId,
            m.score,
            JSON.stringify(m.reasons)
          )
      );
    }

    await db.batch(statements);
    return c.json({ requestId, matchesFound: matches.length, matches }, 201);
  });

  app.post('/seller-offers', requireAuth, requireRole(UserRole.MERCHANT), async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        purchaseRequestId: z.string().min(4),
        listingType: z.enum(['PRODUCT', 'SERVICE']),
        listingId: z.string().min(4),
        offeredPricePi: z.union([z.string(), z.number()]),
        deliveryTerms: z.string().min(5).max(500),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);

    const auth = c.get('auth')!;
    const merchantId = auth.merchantId;
    if (!merchantId) return c.json({ error: 'MERCHANT_ACCOUNT_REQUIRED' }, 403);

    const db = c.env.DB;
    const purchaseRequest = await db
      .prepare("SELECT id, status FROM purchase_requests WHERE id = ? AND status != 'SPAM_FLAGGED'")
      .bind(parsed.data.purchaseRequestId)
      .first<{ id: string; status: string }>();
    if (!purchaseRequest) return c.json({ error: 'PURCHASE_REQUEST_NOT_FOUND' }, 404);

    const listingSql =
      parsed.data.listingType === 'PRODUCT'
        ? 'SELECT id, merchant_id FROM products WHERE id = ? AND is_active = 1'
        : 'SELECT id, merchant_id FROM services WHERE id = ? AND is_active = 1';
    const ownedListing = await db
      .prepare(listingSql)
      .bind(parsed.data.listingId)
      .first<{ id: string; merchant_id: string }>();
    if (!ownedListing) return c.json({ error: 'LISTING_NOT_FOUND' }, 404);
    if (ownedListing.merchant_id !== merchantId) {
      return c.json(
        { error: 'FORBIDDEN', message: 'You can only submit offers referencing your own merchant listings.' },
        403
      );
    }

    let offeredPriceStroops: number;
    try {
      offeredPriceStroops = piToStroops(parsed.data.offeredPricePi);
    } catch (e) {
      return c.json({ error: 'INVALID_PI_AMOUNT', message: (e as Error).message }, 400);
    }
    if (offeredPriceStroops <= 0) {
      return c.json({ error: 'INVALID_PI_AMOUNT', message: 'Offer price must be greater than zero' }, 400);
    }

    const existingOffer = await db
      .prepare('SELECT id FROM seller_offers WHERE purchase_request_id = ? AND merchant_id = ? AND listing_id = ?')
      .bind(parsed.data.purchaseRequestId, merchantId, parsed.data.listingId)
      .first();
    if (existingOffer) return c.json({ error: 'OFFER_ALREADY_EXISTS' }, 409);

    const offerId = generateId('ofr');
    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'SELLER_OFFER_SUBMITTED',
      entityType: 'seller_offer',
      entityId: offerId,
      natureOfChange: `Submitted seller offer of ${stroopsToPi(offeredPriceStroops)} Pi for purchase request ${parsed.data.purchaseRequestId}`,
      ipAddress: getClientIp(c.req.raw.headers),
    });

    await db.batch([
      db
        .prepare(
          `INSERT INTO seller_offers (id, purchase_request_id, merchant_id, listing_type, listing_id, offered_price_stroops, delivery_terms)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          offerId,
          parsed.data.purchaseRequestId,
          merchantId,
          parsed.data.listingType,
          parsed.data.listingId,
          offeredPriceStroops,
          parsed.data.deliveryTerms
        ),
      auditStmt.statement,
    ]);

    return c.json({ offerId, offeredPriceStroops }, 201);
  });

  // =========================================================================
  // Multi-Item Cart Checkout (Atomic Reservation + Per-Merchant Order Creation)
  // =========================================================================
  app.post('/orders/checkout-cart', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        buyerEmail: z.string().trim().email().optional().or(z.literal('')),
        shippingAddress: ShippingAddressSchema.optional(),
        merchantId: z.string().optional(),
        sourcePlatform: z.string().max(40).default('DIRECT_WEB'),
      })
      .safeParse(body || {});
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);

    const db = c.env.DB;
    const auth = c.get('auth');
    const userId = auth?.authType === 'SESSION' ? auth.userId : undefined;
    const guestSessionId = (c.req.header('x-cart-session') || '').trim() || undefined;
    const resolvedBuyerEmail =
      (parsed.data.buyerEmail ? parsed.data.buyerEmail.trim().toLowerCase() : '') ||
      (auth?.authType === 'SESSION' && auth.email ? auth.email.trim().toLowerCase() : '');

    if (!resolvedBuyerEmail && !userId) {
      return c.json(
        { error: 'VALIDATION_ERROR', message: 'Buyer email is required for guest cart checkout.' },
        400
      );
    }

    const cartId = await resolveActiveCart(db, userId, guestSessionId, false);
    if (!cartId) return c.json({ error: 'CART_EMPTY', message: 'No active shopping cart found.' }, 400);

    const cartRows = await db
      .prepare('SELECT * FROM cart_items WHERE cart_id = ? ORDER BY added_at ASC')
      .bind(cartId)
      .all<Record<string, unknown>>();
    const allItems = (cartRows.results || []).filter(
      (r) => !parsed.data.merchantId || String(r.merchant_id) === parsed.data.merchantId
    );
    if (allItems.length === 0) {
      return c.json({ error: 'CART_EMPTY', message: 'Your shopping cart is empty.' }, 400);
    }

    const rawIdemKey = (c.req.header('idempotency-key') || '').trim();
    let scopedIdempotencyKey: string | null = null;
    if (rawIdemKey) {
      if (rawIdemKey.length < 8 || rawIdemKey.length > 128) {
        return c.json({ error: 'VALIDATION_ERROR', message: 'Idempotency-Key must be 8-128 chars.' }, 400);
      }
      scopedIdempotencyKey = `cart_checkout:${userId || guestSessionId || resolvedBuyerEmail}:${rawIdemKey}`;
      const existingIdem = await db
        .prepare('SELECT response_status, response_body_json FROM idempotency_keys WHERE idempotency_key = ?')
        .bind(scopedIdempotencyKey)
        .first<{ response_status: number; response_body_json: string }>();
      if (existingIdem) {
        c.header('X-Idempotent-Replay', 'true');
        return c.json(
          JSON.parse(existingIdem.response_body_json) as Record<string, unknown>,
          existingIdem.response_status as 201
        );
      }
    }

    const reservedHolds: Array<{ productId: string; quantity: number; orderId: string }> = [];
    const rollbackHolds = async () => {
      for (const hold of reservedHolds) {
        await db
          .prepare(
            "UPDATE inventory SET quantity_available = quantity_available + ?, reserved_quantity = MAX(0, reserved_quantity - ?), updated_at = datetime('now') WHERE product_id = ?"
          )
          .bind(hold.quantity, hold.quantity, hold.productId)
          .run()
          .catch(() => {});
      }
    };

    try {
      const grouped = new Map<string, Array<Record<string, unknown>>>();
      for (const item of allItems) {
        const mid = String(item.merchant_id);
        const list = grouped.get(mid) || [];
        list.push(item);
        grouped.set(mid, list);
      }

      const createdOrders: Array<Record<string, unknown>> = [];
      const shippingJson = parsed.data.shippingAddress
        ? JSON.stringify(parsed.data.shippingAddress)
        : null;

      for (const [merchantId, mItems] of grouped.entries()) {
        const merchant = await db
          .prepare('SELECT id, business_name, verification_status, country, support_email, plan_tier, custom_fee_bps FROM merchants WHERE id = ?')
          .bind(merchantId)
          .first<Record<string, unknown>>();
        if (!merchant || merchant.verification_status === 'SUSPENDED' || merchant.verification_status === 'REJECTED') {
          await rollbackHolds();
          return c.json({ error: 'MERCHANT_UNAVAILABLE' }, 403);
        }

        const orderId = generateId('ord');
        const orderReference = `PTC-${Date.now().toString(36).toUpperCase()}-${generateOpaqueToken(2).toUpperCase()}`;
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
            const prod = await db
              .prepare('SELECT * FROM products WHERE id = ? AND is_active = 1')
              .bind(listingId)
              .first<Record<string, unknown>>();
            if (!prod) {
              await rollbackHolds();
              return c.json({ error: 'PRODUCT_NOT_FOUND', message: `Product ${listingId} is no longer available.` }, 409);
            }

            // Atomic conditional stock reservation
            const resUpdate = await db
              .prepare(
                `UPDATE inventory
                 SET quantity_available = quantity_available - ?,
                     reserved_quantity = reserved_quantity + ?,
                     updated_at = datetime('now')
                 WHERE product_id = ? AND quantity_available >= ?`
              )
              .bind(qty, qty, listingId, qty)
              .run();

            if (!resUpdate.meta.changes || resUpdate.meta.changes < 1) {
              await rollbackHolds();
              return c.json(
                {
                  error: 'INSUFFICIENT_INVENTORY',
                  message: `Insufficient stock available for "${String(prod.title)}".`,
                },
                409
              );
            }
            reservedHolds.push({ productId: listingId, quantity: qty, orderId });

            let unitPriceStroops = Number(prod.price_stroops);
            if (ci.variant_sku) {
              const variants = safeJsonParse<Array<{ sku?: string; pricePi?: string }>>(prod.variants_json, []);
              const v = variants.find((x) => x.sku === String(ci.variant_sku));
              if (v?.pricePi) {
                try {
                  unitPriceStroops = piToStroops(v.pricePi);
                } catch {
                  // Ignore malformed variant override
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
            const srv = await db
              .prepare('SELECT * FROM services WHERE id = ? AND is_active = 1')
              .bind(listingId)
              .first<Record<string, unknown>>();
            if (!srv) {
              await rollbackHolds();
              return c.json({ error: 'SERVICE_NOT_FOUND', message: `Service ${listingId} is no longer available.` }, 409);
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

        const guestCheckoutToken = await createGuestCheckoutTokenAsync(
          orderId,
          merchantId,
          c.get('runtimeConfig').sessionSecret
        );

        const auditStmt = await buildAuditInsertStatement(db, {
          actorUserId: userId,
          actorRole: auth?.role,
          action: 'CART_ORDER_CREATED',
          entityType: 'order',
          entityId: orderId,
          metadata: { itemCount: resolvedLines.length, totalStroops: netBeforeFeeStroops },
          ipAddress: getClientIp(c.req.raw.headers),
        });

        const stmts: D1PreparedStatement[] = [
          db
            .prepare(
              `INSERT INTO orders (id, order_reference, merchant_id, buyer_user_id, buyer_email, subtotal_stroops, discount_stroops, service_fee_stroops, total_stroops, status, lifecycle_stage, shipping_address_json, source_platform)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'AWAITING_PAYMENT', 'AWAITING_PAYMENT', ?, ?)`
            )
            .bind(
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
            ),
          db
            .prepare(
              `INSERT INTO order_timeline_events (id, order_id, stage, actor_type, actor_user_id, title, description)
               VALUES (?, ?, 'AWAITING_PAYMENT', ?, ?, 'Order Created', ?)`
            )
            .bind(
              generateId('ote'),
              orderId,
              userId ? 'BUYER' : 'SYSTEM',
              userId ?? null,
              `Cart checkout initialized with ${resolvedLines.length} line item(s) awaiting Pi payment verification.`
            ),
          auditStmt.statement,
        ];

        for (const line of resolvedLines) {
          stmts.push(
            db
              .prepare(
                `INSERT INTO order_items (id, order_id, item_type, item_id, title, quantity, unit_price_stroops, line_total_stroops)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
              )
              .bind(
                generateId('oit'),
                orderId,
                line.listingType,
                line.listingId,
                line.title,
                line.quantity,
                line.unitPriceStroops,
                line.lineGrossStroops
              )
          );
          if (line.listingType === 'PRODUCT') {
            stmts.push(
              db
                .prepare(
                  `INSERT INTO inventory_reservations (id, order_id, product_id, quantity, status, expires_at)
                   VALUES (?, ?, ?, ?, 'RESERVED', datetime('now', '+30 minutes'))`
                )
                .bind(generateId('irv'), orderId, line.listingId, line.quantity)
            );
          }
        }

        await db.batch(stmts);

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

      // Remove checked-out items from active cart
      for (const ci of allItems) {
        await db.prepare('DELETE FROM cart_items WHERE id = ?').bind(String(ci.id)).run();
      }
      const remaining = await db
        .prepare('SELECT COUNT(*) as cnt FROM cart_items WHERE cart_id = ?')
        .bind(cartId)
        .first<{ cnt: number }>();
      if ((remaining?.cnt || 0) === 0) {
        await db
          .prepare("UPDATE shopping_carts SET status = 'CHECKED_OUT', updated_at = datetime('now') WHERE id = ?")
          .bind(cartId)
          .run();
      }

      const responseBody = {
        order: createdOrders[0],
        orders: createdOrders,
        multiMerchant: createdOrders.length > 1,
      };

      if (scopedIdempotencyKey) {
        await db
          .prepare(
            `INSERT INTO idempotency_keys (idempotency_key, scope, response_status, response_body_json)
             VALUES (?, 'commerce.cart.checkout', 201, ?)`
          )
          .bind(scopedIdempotencyKey, JSON.stringify(responseBody))
          .run();
      }

      return c.json(responseBody, 201);
    } catch (err) {
      await rollbackHolds();
      throw err;
    }
  });

  app.post('/orders', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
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
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);

    const d = parsed.data;
    const db = c.env.DB;
    const auth = c.get('auth');
    const resolvedBuyerEmail =
      (d.buyerEmail ? d.buyerEmail.trim().toLowerCase() : '') ||
      (auth?.authType === 'SESSION' && auth.email ? auth.email.trim().toLowerCase() : '');
    if (!resolvedBuyerEmail && (!auth || auth.authType !== 'SESSION')) {
      return c.json(
        {
          error: 'VALIDATION_ERROR',
          message: 'Buyer email is required for guest or external checkout orders.',
        },
        400
      );
    }

    const rawIdemKey = (c.req.header('idempotency-key') || '').trim();
    let scopedIdempotencyKey: string | null = null;
    if (rawIdemKey) {
      if (rawIdemKey.length < 8 || rawIdemKey.length > 128) {
        return c.json(
          {
            error: 'VALIDATION_ERROR',
            message: 'Idempotency-Key header must be between 8 and 128 characters.',
          },
          400
        );
      }
      const callerScope =
        auth?.authType === 'API_KEY' && auth.merchantId
          ? `api:${auth.merchantId}`
          : auth?.authType === 'SESSION' && auth.userId
            ? `user:${auth.userId}`
            : `guest:${resolvedBuyerEmail}`;
      scopedIdempotencyKey = `order_create:${callerScope}:${rawIdemKey}`;

      const existingIdem = await db
        .prepare('SELECT response_status, response_body_json FROM idempotency_keys WHERE idempotency_key = ?')
        .bind(scopedIdempotencyKey)
        .first<{ response_status: number; response_body_json: string }>();
      if (existingIdem) {
        c.header('X-Idempotent-Replay', 'true');
        return c.json(
          JSON.parse(existingIdem.response_body_json) as Record<string, unknown>,
          existingIdem.response_status as 201
        );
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
      if (!auth || auth.authType !== 'API_KEY' || !auth.merchantId) {
        return c.json(
          {
            error: 'MERCHANT_API_KEY_REQUIRED',
            message: 'External cart orders require authenticated merchant API key authorization.',
          },
          401
        );
      }
      if (!d.externalAmountPi || !d.externalTitle) {
        return c.json({ error: 'EXTERNAL_ORDER_DETAILS_REQUIRED' }, 400);
      }
      merchantId = auth.merchantId;
      const merch = await db
        .prepare('SELECT plan_tier, custom_fee_bps, verification_status FROM merchants WHERE id = ?')
        .bind(merchantId)
        .first<{ plan_tier: PlanTier; custom_fee_bps: number | null; verification_status: string }>();
      if (!merch) return c.json({ error: 'MERCHANT_NOT_FOUND' }, 404);
      if (merch.verification_status === 'SUSPENDED' || merch.verification_status === 'REJECTED') {
        return c.json(
          { error: 'MERCHANT_UNAVAILABLE', message: 'This merchant account is currently suspended or unavailable.' },
          403
        );
      }
      planTier = merch.plan_tier;
      customFeeBps = merch.custom_fee_bps;
      unitPriceStroops = piToStroops(d.externalAmountPi);
      subtotalStroops = unitPriceStroops * d.quantity;
      itemTitle = d.externalTitle;
    } else if (d.listingType === 'PRODUCT') {
      if (!d.listingId) return c.json({ error: 'LISTING_ID_REQUIRED' }, 400);
      const prod = await db
        .prepare(
          `SELECT p.*, i.quantity_available, m.plan_tier, m.custom_fee_bps, m.verification_status
           FROM products p
           JOIN inventory i ON i.product_id = p.id
           JOIN merchants m ON m.id = p.merchant_id
           WHERE p.id = ? AND p.is_active = 1`
        )
        .bind(d.listingId)
        .first<Record<string, unknown>>();

      if (!prod) return c.json({ error: 'PRODUCT_NOT_FOUND' }, 404);
      if (prod.verification_status === 'SUSPENDED' || prod.verification_status === 'REJECTED') {
        return c.json(
          { error: 'MERCHANT_UNAVAILABLE', message: 'This merchant account is currently suspended or unavailable.' },
          403
        );
      }

      if (Number(prod.quantity_available) < d.quantity) {
        return c.json(
          { error: 'INSUFFICIENT_INVENTORY', message: 'Requested quantity exceeds available inventory' },
          409
        );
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
      if (!d.listingId) return c.json({ error: 'LISTING_ID_REQUIRED' }, 400);
      const srv = await db
        .prepare(
          `SELECT s.*, m.plan_tier, m.custom_fee_bps, m.verification_status
           FROM services s
           JOIN merchants m ON m.id = s.merchant_id
           WHERE s.id = ? AND s.is_active = 1`
        )
        .bind(d.listingId)
        .first<Record<string, unknown>>();

      if (!srv) return c.json({ error: 'SERVICE_NOT_FOUND' }, 404);
      if (srv.verification_status === 'SUSPENDED' || srv.verification_status === 'REJECTED') {
        return c.json(
          { error: 'MERCHANT_UNAVAILABLE', message: 'This merchant account is currently suspended or unavailable.' },
          403
        );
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

    const orderId = generateId('ord');
    const orderReference = `PTC-${Date.now().toString(36).toUpperCase()}-${generateOpaqueToken(2).toUpperCase()}`;

    const merchantInfo = await db
      .prepare('SELECT id, business_name, verification_status, country, support_email FROM merchants WHERE id = ?')
      .bind(merchantId)
      .first();

    const guestCheckoutToken = await createGuestCheckoutTokenAsync(
      orderId,
      merchantId,
      c.get('runtimeConfig').sessionSecret
    );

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

    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth?.userId,
      actorRole: auth?.role,
      action: 'ORDER_CREATED',
      entityType: 'order',
      entityId: orderId,
      metadata: { totalStroops: netBeforeFeeStroops, feeStroops: commission.feeStroops },
      ipAddress: getClientIp(c.req.raw.headers),
    });

    const orderBatch: D1PreparedStatement[] = [
      db
        .prepare(
          `INSERT INTO orders (id, order_reference, external_order_id, merchant_id, store_id, buyer_user_id, buyer_email, subtotal_stroops, discount_stroops, service_fee_stroops, total_stroops, status, source_platform)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'AWAITING_PAYMENT', ?)`
        )
        .bind(
          orderId,
          orderReference,
          d.externalOrderId ?? null,
          merchantId,
          d.storeId ?? null,
          auth?.userId ?? null,
          resolvedBuyerEmail || '',
          subtotalStroops,
          discountStroops,
          commission.feeStroops,
          netBeforeFeeStroops,
          d.sourcePlatform
        ),
      db
        .prepare(
          `INSERT INTO order_items (id, order_id, item_type, item_id, title, quantity, unit_price_stroops, line_total_stroops)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          generateId('oit'),
          orderId,
          d.listingType === 'EXTERNAL_CART' ? 'EXTERNAL_CART_ITEM' : d.listingType,
          d.listingId ?? null,
          itemTitle,
          d.quantity,
          unitPriceStroops,
          subtotalStroops
        ),
      auditStmt.statement,
    ];

    if (scopedIdempotencyKey) {
      orderBatch.push(
        db
          .prepare(
            `INSERT INTO idempotency_keys (idempotency_key, scope, response_status, response_body_json)
             VALUES (?, 'commerce.order.create', 201, ?)`
          )
          .bind(scopedIdempotencyKey, JSON.stringify(responseBody))
      );
    }

    try {
      await db.batch(orderBatch);
    } catch (err) {
      if (scopedIdempotencyKey) {
        const raced = await db
          .prepare('SELECT response_status, response_body_json FROM idempotency_keys WHERE idempotency_key = ?')
          .bind(scopedIdempotencyKey)
          .first<{ response_status: number; response_body_json: string }>();
        if (raced) {
          c.header('X-Idempotent-Replay', 'true');
          return c.json(
            JSON.parse(raced.response_body_json) as Record<string, unknown>,
            raced.response_status as 201
          );
        }
      }
      throw err;
    }

    // Best-effort 0013 extensions (safe even on partial migration regression tests)
    try {
      const extStmts: D1PreparedStatement[] = [];
      if (d.shippingAddress) {
        extStmts.push(
          db
            .prepare("UPDATE orders SET lifecycle_stage = 'AWAITING_PAYMENT', shipping_address_json = ? WHERE id = ?")
            .bind(JSON.stringify(d.shippingAddress), orderId)
        );
      }
      extStmts.push(
        db
          .prepare(
            `INSERT INTO order_timeline_events (id, order_id, stage, actor_type, actor_user_id, title, description)
             VALUES (?, ?, 'AWAITING_PAYMENT', ?, ?, 'Order Created', ?)`
          )
          .bind(
            generateId('ote'),
            orderId,
            auth?.userId ? 'BUYER' : 'SYSTEM',
            auth?.userId ?? null,
            `Order ${orderReference} initialized for ${itemTitle}.`
          )
      );
      if (extStmts.length > 0) await db.batch(extStmts);
    } catch (extErr) {
      if (!isMissingSchemaError(extErr)) throw extErr;
    }

    return c.json(responseBody, 201);
  });

  app.get('/orders/:id', async (c) => {
    const db = c.env.DB;
    const auth = c.get('auth');
    const sessionAuthError = c.get('sessionAuthError');
    const idOrRef = c.req.param('id');
    const guestToken =
      c.req.header('x-guest-checkout-token')?.trim() ||
      c.req.query('guestCheckoutToken')?.trim() ||
      '';

    const inspectedGuest = guestToken
      ? await inspectAndVerifyGuestCheckoutTokenAsync(guestToken, c.get('runtimeConfig').sessionSecret)
      : { valid: false as const };

    if (!inspectedGuest.valid && !auth) {
      if (sessionAuthError === 'AUTH_SERVICE_UNAVAILABLE') {
        return c.json(
          {
            error: 'AUTH_SERVICE_UNAVAILABLE',
            message: 'Unable to verify session right now. Please retry shortly.',
          },
          503
        );
      }
      if (guestToken) {
        return c.json(
          {
            error: 'INVALID_CHECKOUT_TOKEN',
            message: 'Guest checkout token is invalid or expired.',
          },
          401
        );
      }
      if (sessionAuthError === 'SESSION_IDLE_EXPIRED') {
        return c.json(
          {
            error: 'SESSION_IDLE_EXPIRED',
            message: 'Your session expired due to inactivity. Please sign in again.',
          },
          401
        );
      }
      return c.json(
        {
          error: 'AUTHENTICATION_OR_CHECKOUT_TOKEN_REQUIRED',
          message: 'Sign in or provide a valid guest checkout token to view order details.',
        },
        401
      );
    }

    const order = await db
      .prepare(
        `SELECT o.*, m.business_name, m.verification_status, m.country, m.support_email
         FROM orders o
         JOIN merchants m ON m.id = o.merchant_id
         WHERE o.id = ? OR o.order_reference = ?`
      )
      .bind(idOrRef, idOrRef)
      .first<Record<string, unknown>>();

    if (!order) {
      if (!auth) {
        return c.json(
          {
            error: 'INVALID_CHECKOUT_TOKEN',
            message: 'Guest checkout token is invalid or does not match this order.',
          },
          401
        );
      }
      if (auth.role === UserRole.ADMIN || auth.role === UserRole.SUPER_ADMIN) {
        return c.json({ error: 'ORDER_NOT_FOUND' }, 404);
      }
      return c.json({ error: 'FORBIDDEN', message: 'You do not have permission to view this order.' }, 403);
    }

    const guestCheck = inspectedGuest.valid
      ? await verifyGuestCheckoutTokenAsync(
          guestToken,
          String(order.id),
          c.get('runtimeConfig').sessionSecret
        )
      : { valid: false };

    const isAuthorizedDetailViewer =
      guestCheck.valid ||
      (Boolean(auth) &&
        (auth!.role === UserRole.ADMIN ||
          auth!.role === UserRole.SUPER_ADMIN ||
          (auth!.merchantId && auth!.merchantId === String(order.merchant_id)) ||
          (order.buyer_user_id && auth!.userId === String(order.buyer_user_id)) ||
          (!order.buyer_user_id &&
            order.buyer_email &&
            auth!.email &&
            String(order.buyer_email).toLowerCase() === auth!.email.toLowerCase())));

    if (!isAuthorizedDetailViewer) {
      if (!auth) {
        return c.json(
          {
            error: 'INVALID_CHECKOUT_TOKEN',
            message: 'Guest checkout token is invalid or does not match this order.',
          },
          401
        );
      }
      return c.json({ error: 'FORBIDDEN', message: 'You do not have permission to view this order.' }, 403);
    }

    const [itemsRes, payment, sellerPayout, shipment, timelineRes, returnsRes] = await Promise.all([
      db.prepare('SELECT * FROM order_items WHERE order_id = ?').bind(String(order.id)).all(),
      db
        .prepare('SELECT * FROM payments WHERE order_id = ? ORDER BY created_at DESC LIMIT 1')
        .bind(String(order.id))
        .first<Record<string, unknown>>(),
      db
        .prepare('SELECT * FROM seller_payouts WHERE order_id = ? LIMIT 1')
        .bind(String(order.id))
        .first<Record<string, unknown>>()
        .catch((err) => {
          if (isMissingSchemaError(err)) return null;
          throw err;
        }),
      db
        .prepare('SELECT * FROM order_shipments WHERE order_id = ? LIMIT 1')
        .bind(String(order.id))
        .first<Record<string, unknown>>()
        .catch((err) => {
          if (isMissingSchemaError(err)) return null;
          throw err;
        }),
      db
        .prepare('SELECT * FROM order_timeline_events WHERE order_id = ? ORDER BY created_at ASC')
        .bind(String(order.id))
        .all<Record<string, unknown>>()
        .catch((err) => {
          if (isMissingSchemaError(err)) return { results: [] };
          throw err;
        }),
      db
        .prepare('SELECT * FROM return_requests WHERE order_id = ? ORDER BY created_at DESC')
        .bind(String(order.id))
        .all<Record<string, unknown>>()
        .catch((err) => {
          if (isMissingSchemaError(err)) return { results: [] };
          throw err;
        }),
    ]);

    const lifecycleStage = normalizeLifecycleStage(
      order.lifecycle_stage ? String(order.lifecycle_stage) : undefined,
      String(order.status)
    );

    return c.json({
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
      items: itemsRes.results || [],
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
      timeline: timelineRes.results || [],
      returns: returnsRes.results || [],
    });
  });

  app.post('/orders/:id/returns', requireAuth, async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        reasonCategory: z.enum(['DAMAGED', 'NOT_AS_DESCRIBED', 'MISSING_ITEMS', 'WRONG_ITEM', 'CHANGED_MIND', 'OTHER']),
        description: z.string().trim().min(10).max(2000),
        evidenceRef: z.string().trim().max(500).optional(),
      })
      .safeParse(body);
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);

    if (parsed.data.evidenceRef) {
      const safeRef = isSafeEvidenceRefOrUrl(parsed.data.evidenceRef);
      if (!safeRef.valid) {
        return c.json({ error: 'UNSAFE_EVIDENCE_REFERENCE', message: safeRef.reason }, 400);
      }
    }

    const db = c.env.DB;
    const auth = c.get('auth')!;
    const idOrRef = c.req.param('id');

    const order = await db
      .prepare('SELECT o.*, m.user_id as merchant_owner_user_id FROM orders o JOIN merchants m ON m.id = o.merchant_id WHERE o.id = ? OR o.order_reference = ?')
      .bind(idOrRef, idOrRef)
      .first<Record<string, unknown>>();
    if (!order) return c.json({ error: 'ORDER_NOT_FOUND' }, 404);

    const isOwner =
      (order.buyer_user_id && String(order.buyer_user_id) === auth.userId) ||
      (order.buyer_email && auth.email && String(order.buyer_email).toLowerCase() === auth.email.toLowerCase());
    if (!isOwner) {
      return c.json({ error: 'FORBIDDEN', message: 'Only the buyer may request a return for this order.' }, 403);
    }

    const payment = await db
      .prepare('SELECT id, status, completed_at FROM payments WHERE order_id = ? ORDER BY created_at DESC LIMIT 1')
      .bind(String(order.id))
      .first<{ id: string; status: string; completed_at: string | null }>();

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
      return c.json({ error: 'RETURN_NOT_ELIGIBLE', message: eligibility.reason }, 400);
    }

    const transition = validateLifecycleTransition(
      currentStage,
      OrderLifecycleStage.RETURN_REQUESTED,
      UserRole.BUYER
    );
    if (!transition.valid) {
      return c.json({ error: 'INVALID_LIFECYCLE_TRANSITION', message: transition.reason }, 400);
    }

    const existingActive = await db
      .prepare("SELECT id FROM return_requests WHERE order_id = ? AND status IN ('REQUESTED', 'APPROVED', 'RETURNED')")
      .bind(String(order.id))
      .first();
    if (existingActive) {
      return c.json({ error: 'RETURN_ALREADY_ACTIVE', message: 'An active return request already exists for this order.' }, 409);
    }

    const returnId = generateId('ret');
    const evidence = parsed.data.evidenceRef ? [sanitizeHttpsImageUrl(parsed.data.evidenceRef) || parsed.data.evidenceRef] : [];
    const legacyStatus = mapLifecycleStageToLegacyOrderStatus(OrderLifecycleStage.RETURN_REQUESTED);
    const auditStmt = await buildAuditInsertStatement(db, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'RETURN_REQUESTED',
      entityType: 'return_request',
      entityId: returnId,
      metadata: { orderId: String(order.id), reasonCategory: parsed.data.reasonCategory },
      ipAddress: getClientIp(c.req.raw.headers),
    });

    await db.batch([
      db
        .prepare(
          `INSERT INTO return_requests (id, order_id, payment_id, merchant_id, buyer_user_id, reason_category, description, evidence_json, eligibility_status, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'REQUESTED')`
        )
        .bind(
          returnId,
          String(order.id),
          payment?.id ?? null,
          String(order.merchant_id),
          auth.userId,
          parsed.data.reasonCategory,
          parsed.data.description,
          JSON.stringify(evidence),
          eligibility.eligibilityStatus
        ),
      db
        .prepare("UPDATE orders SET lifecycle_stage = 'RETURN_REQUESTED', status = ?, updated_at = datetime('now') WHERE id = ?")
        .bind(legacyStatus, String(order.id)),
      db
        .prepare(
          `INSERT INTO order_timeline_events (id, order_id, stage, actor_type, actor_user_id, title, description)
           VALUES (?, ?, 'RETURN_REQUESTED', 'BUYER', ?, 'Return Requested', ?)`
        )
        .bind(generateId('ote'), String(order.id), auth.userId, `Reason: ${parsed.data.reasonCategory} — ${parsed.data.description.slice(0, 180)}`),
      db
        .prepare("INSERT INTO notifications (id, user_id, category, title, body) VALUES (?, ?, 'ORDER_RETURN', ?, ?)")
        .bind(
          generateId('ntf'),
          String(order.merchant_owner_user_id),
          `Return Request · ${String(order.order_reference)}`,
          `Buyer submitted a return request (${parsed.data.reasonCategory}). Review in Merchant Portal -> Orders.`
        ),
      auditStmt.statement,
    ]);

    return c.json({
      returnRequest: {
        id: returnId,
        orderId: String(order.id),
        status: 'REQUESTED',
        eligibilityStatus: eligibility.eligibilityStatus,
        reasonCategory: parsed.data.reasonCategory,
      },
    }, 201);
  });

  app.get('/invoices/me', requireAuth, async (c) => {
    const auth = c.get('auth')!;
    const res = await c.env.DB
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
      .bind(auth.userId, auth.email || '', auth.email || '')
      .all<Record<string, unknown>>();

    return c.json({
      invoices: (res.results || []).map((r) => {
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

  return app;
}
