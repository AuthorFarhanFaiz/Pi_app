import { Hono } from 'hono';
import { z } from 'zod';
import { matchPurchaseRequestToListings } from '../../../../packages/matching-engine/src/matcher.ts';
import { calculateCommission } from '../../../../packages/payment-core/src/commission-engine.ts';
import { multiplyBpsStroops, piToStroops, stroopsToPi, subStroops } from '../../../../packages/payment-core/src/decimal-money.ts';
import { PlanTier, UserRole } from '../../../../packages/shared/src/types.ts';
import {
  createGuestCheckoutTokenAsync,
  generateId,
  generateOpaqueToken,
  inspectAndVerifyGuestCheckoutTokenAsync,
  verifyGuestCheckoutTokenAsync,
} from '../crypto.ts';
import { buildAuditInsertStatement, getClientIp, requireAuth, requireRole } from '../security.ts';
import type { WorkerEnv, WorkerVariables } from '../types.ts';

function isMissingSchemaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /no such table|no such column|has no column named/i.test(msg);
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
    const db = c.env.DB;

    const [productsRes, servicesRes] = await Promise.all([
      db
        .prepare(
          `SELECT p.*, i.quantity_available, m.business_name, m.verification_status, m.reputation_avg_x100, m.country, m.plan_tier, c.name as category_name, c.slug as category_slug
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
      .filter(
        (p) =>
          matchesCategory(p) &&
          (!search || String(p.title).toLowerCase().includes(search) || String(p.description).toLowerCase().includes(search))
      )
      .map((p) => ({
        ...p,
        listingType: 'PRODUCT',
        pricePi: stroopsToPi(Number(p.price_stroops)),
      }));

    const filteredServices = (servicesRes.results || [])
      .filter(
        (s) =>
          matchesCategory(s) &&
          (!search || String(s.title).toLowerCase().includes(search) || String(s.description).toLowerCase().includes(search))
      )
      .map((s) => ({
        ...s,
        listingType: 'SERVICE',
        pricePi: stroopsToPi(Number(s.rate_stroops)),
      }));

    return c.json({
      products: filteredProducts,
      services: filteredServices,
    });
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

  app.post('/orders', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = z
      .object({
        listingType: z.enum(['PRODUCT', 'SERVICE', 'EXTERNAL_CART']),
        listingId: z.string().optional(),
        quantity: z.number().int().min(1).max(10000).default(1),
        buyerEmail: z.string().trim().email().optional().or(z.literal('')),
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

    const [itemsRes, payment, sellerPayout] = await Promise.all([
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
    ]);

    return c.json({
      order: {
        ...order,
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
    });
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
