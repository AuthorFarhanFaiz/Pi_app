import { Router } from 'express';
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { piToStroops, stroopsToPi, multiplyBpsStroops, subStroops } from '../../../../packages/payment-core/src/decimal-money.ts';
import { calculateCommission } from '../../../../packages/payment-core/src/commission-engine.ts';
import { matchPurchaseRequestToListings } from '../../../../packages/matching-engine/src/matcher.ts';
import { PlanTier, UserRole } from '../../../../packages/shared/src/types.ts';
import {
  createGuestCheckoutToken,
  inspectAndVerifyGuestCheckoutToken,
  verifyGuestCheckoutToken,
} from '../../../../packages/security/src/crypto.ts';
import { getSessionSecret } from '../config/env.ts';
import { requireAuth, requireRole, writeAuditLog } from '../middleware/security.ts';

function isMissingSchemaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /no such table|no such column|has no column named/i.test(msg);
}

export function createCommerceRouter(db: Database.Database): Router {
  const router = Router();

  // Public overview statistics (100% genuine database counts — never fabricated)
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

    const products = db
      .prepare(
        `SELECT p.*, i.quantity_available, m.business_name, m.verification_status, m.reputation_avg_x100, m.country, m.plan_tier, c.name as category_name, c.slug as category_slug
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
      .filter((p) => matchesCategory(p) && (!search || String(p.title).toLowerCase().includes(search) || String(p.description).toLowerCase().includes(search)))
      .map((p) => ({
        ...p,
        listingType: 'PRODUCT',
        pricePi: stroopsToPi(Number(p.price_stroops)),
      }));

    const filteredServices = services
      .filter((s) => matchesCategory(s) && (!search || String(s.title).toLowerCase().includes(search) || String(s.description).toLowerCase().includes(search)))
      .map((s) => ({
        ...s,
        listingType: 'SERVICE',
        pricePi: stroopsToPi(Number(s.rate_stroops)),
      }));

    return res.json({
      products: filteredProducts,
      services: filteredServices,
    });
  });

  // Buyer purchase requests + automated genuine matching engine
  router.get('/purchase-requests', (req, res) => {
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

    // Spam prevention: limit open requests per buyer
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

    // Gather genuine active listings from active merchants to match against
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

  /**
   * Server-authoritative order creation.
   * Recalculates item totals, discounts, and platform service fee strictly on the backend.
   * Supports both direct catalog purchases and external WooCommerce/API merchant orders.
   */
  router.post('/orders', (req, res) => {
    const schema = z.object({
      listingType: z.enum(['PRODUCT', 'SERVICE', 'EXTERNAL_CART']),
      listingId: z.string().optional(),
      quantity: z.number().int().min(1).max(10000).default(1),
      buyerEmail: z.string().trim().email().optional().or(z.literal('')),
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
          ? `api:${req.auth.merchantId}`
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
      // Must be authenticated via merchant API key! Never allow anonymous browser requests to supply arbitrary external amounts.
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
        | {
            plan_tier: PlanTier;
            custom_fee_bps: number | null;
            verification_status: string;
          }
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
    try {
      sellerPayout = db
        .prepare('SELECT * FROM seller_payouts WHERE order_id = ? LIMIT 1')
        .get(String(order.id)) as Record<string, unknown> | undefined;
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }

    return res.json({
      order: {
        ...order,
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

