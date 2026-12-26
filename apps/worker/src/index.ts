
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';
import { SUBSCRIPTION_PLANS } from '../../../packages/shared/src/pi-constants.ts';
import {
  buildConfigDiagnostics,
  buildPublicClientConfig,
  loadWorkerConfig,
  resolveEffectivePiMode,
  type WorkerRuntimeConfig,
} from './config.ts';
import { decryptSecretAsync, isMissingSchemaError, signHmacPayloadAsync } from './crypto.ts';
import { WorkerPiNetworkClient } from './pi-client.ts';
import {
  applyNoStoreHeaders,
  attachAuthMiddleware,
  createRateLimiter,
  logStructured,
  requestIdMiddleware,
} from './security.ts';
import { createAdminRoutes } from './routes/admin.ts';
import { createAiRoutes } from './routes/ai.ts';
import { createAuthRoutes } from './routes/auth.ts';
import { createCommerceRoutes } from './routes/commerce.ts';
import { createMerchantsRoutes } from './routes/merchants.ts';
import { createPaymentsRoutes } from './routes/payments.ts';
import { createTrustRoutes } from './routes/trust.ts';
import { createSupportRoutes } from './routes/support.ts';
import { createSupportAdminRoutes } from './routes/support-admin.ts';
import type { AiProviderAdapter } from '../../../packages/ai-core/src/providers.ts';
import type { WebhookQueueMessage, WorkerEnv, WorkerVariables } from './types.ts';
import { deliverSingleWebhook } from './webhook-dispatcher.ts';

export interface CreateWorkerAppOptions {
  piClient?: WorkerPiNetworkClient;
  aiAdapter?: AiProviderAdapter;
  a2uFetch?: typeof fetch;
}

export function createWorkerApp(options?: CreateWorkerAppOptions) {
  const app = new Hono<{ Bindings: WorkerEnv; Variables: WorkerVariables }>();

  const resolvePiClient = (
    c: { env: WorkerEnv; get: (k: 'runtimeConfig') => WorkerRuntimeConfig }
  ): WorkerPiNetworkClient => {
    if (options?.piClient) return options.piClient;
    const cfg = c.get('runtimeConfig');
    return new WorkerPiNetworkClient({
      mode: cfg.piNetworkMode,
      apiBaseUrl: cfg.piApiBaseUrl,
      apiKey: cfg.piApiKey,
    });
  };

  app.use('*', requestIdMiddleware);

  app.use('*', async (c, next) => {
    const cfg = loadWorkerConfig(c.env, c.req.url);
    c.set('runtimeConfig', cfg);
    await next();
  });

  app.use(
    '*',
    secureHeaders({
      strictTransportSecurity: 'max-age=31536000',
      xFrameOptions: false,
      crossOriginOpenerPolicy: 'same-origin-allow-popups',
      referrerPolicy: 'strict-origin-when-cross-origin',
      permissionsPolicy: {
        camera: ['self'],
        geolocation: [],
        microphone: [],
        payment: ['self'],
      },
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'", 'https://sdk.minepi.com'],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com'],
        imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
        connectSrc: [
          "'self'",
          'https://api.minepi.com',
          'https://sdk.minepi.com',
          'https://sandbox.minepi.com',
          'https://accounts.pinet.com',
          'https://api.testnet.minepi.com',
          'https://socialchain.app',
        ],
        frameSrc: [
          "'self'",
          'https://sandbox.minepi.com',
          'https://app-cdn.minepi.com',
          'https://wallet.pinet.com',
          'https://accounts.pinet.com',
        ],
        frameAncestors: [
          "'self'",
          'https://minepi.com',
          'https://*.minepi.com',
          'https://pinet.com',
          'https://*.pinet.com',
          'https://*.socialchain.app',
        ],
      },
    })
  );

  // CORS: allow configured origins and only the explicitly approved preview Worker.
  app.use('*', async (c, next) => {
    const cfg = c.get('runtimeConfig');

    const corsMiddleware = cors({
      origin: (origin) => {
        if (!origin) return undefined;

        const isApprovedPreviewWorkerOrigin =
          cfg.isPreview &&
          origin === 'https://pr2-pi-app.farhanfaiz-author.workers.dev';

        if (
          !cfg.isProduction ||
          cfg.allowedOrigins.includes(origin) ||
          isApprovedPreviewWorkerOrigin
        ) {
          return origin;
        }

        return undefined;
      },
      credentials: true,
      allowHeaders: [
        'Content-Type',
        'Authorization',
        'X-CSRF-Token',
        'Idempotency-Key',
        'X-Session-Passive',
        'X-Session-Token',
        'X-Client-Context',
        'X-Request-Id',
        'X-Guest-Checkout-Token',
        'X-Cart-Session',
      ],
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    });

    return corsMiddleware(c, next);
  });

  const apiLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    maxRequests: 180,
    keyPrefix: 'api',
  });

  const paymentMutationLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    maxRequests: 60,
    keyPrefix: 'pay_mut',
  });

  const supportSubmitLimiter = createRateLimiter({ windowMs: 60 * 60 * 1000, maxRequests: 5, keyPrefix: 'support_submit' });

  const aiChatLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    maxRequests: 30,
    keyPrefix: 'ai_chat',
  });

  app.use('/api/*', async (c, next) => {
    await next();
    applyNoStoreHeaders(c.res.headers);
  });

  app.use('/api/*', attachAuthMiddleware);

  app.use('/api/*', async (c, next) => {
    if (c.req.path === '/api/v1/ai/chat') {
      return next();
    }
    return apiLimiter(c, next);
  });

  app.use('/api/v1/payments/create', paymentMutationLimiter);
  app.use('/api/v1/payments/approve', paymentMutationLimiter);
  app.use('/api/v1/payments/complete', paymentMutationLimiter);
  app.use('/api/v1/payments/:piPaymentId/reconcile', paymentMutationLimiter);
  app.use('/api/v1/payments/disputes', paymentMutationLimiter);
  app.use('/api/v1/payments/refunds', paymentMutationLimiter);

  app.use('/api/v1/ai/chat', async (c, next) => {
    const res = await aiChatLimiter(c, next);
    c.res.headers.set('X-RateLimit-Scope', 'ai-chat');
    return res;
  });

  app.get('/api/v1/config/public', async (c) => {
    const cfg = c.get('runtimeConfig');
    const piClient = resolvePiClient(c);

    const pub = await buildPublicClientConfig(
      cfg,
      c.env.DB,
      piClient.getMode(),
      piClient.isSandboxHarnessActive(),
      c.env
    );

    return c.json(pub);
  });

  app.get('/api/v1/health', async (c) => {
    const cfg = c.get('runtimeConfig');
    const piClient = resolvePiClient(c);

    const dbCheck = await c.env.DB.prepare('SELECT 1 as ok')
      .first<{ ok: number }>()
      .catch(() => ({ ok: 0 }));

    const pub = await buildPublicClientConfig(
      cfg,
      c.env.DB,
      piClient.getMode(),
      piClient.isSandboxHarnessActive(),
      c.env
    );

    const diag = await buildConfigDiagnostics(
      cfg,
      c.env.DB,
      c.env,
      piClient.getMode(),
      piClient.isSandboxHarnessActive()
    );

    return c.json({
      status: dbCheck?.ok === 1 ? 'healthy' : 'degraded',
      service: 'pi-trade-connect-worker',
      runtime: 'cloudflare-workers-hono-d1',
      version: '1.0.1',
      piNetworkMode: pub.piNetworkMode,
      piSdkSandboxMode: pub.piSdkSandboxMode,
      sandboxHarnessActive: pub.sandboxHarnessActive,
      piAppIdConfigured: pub.piCredentialsConfigured.appId,
      highValuePaymentsEnabled: pub.highValuePaymentsEnabled,
      custodialA2uPayoutsEnabled: pub.custodialA2uPayoutsEnabled,
      downloadsReady: pub.downloadsReady,
      emailDeliveryConfigured: pub.emailDeliveryConfigured,
      aiProviderConfigured: pub.aiProviderConfigured,
      configReady: diag.overallReady,
      bindings: diag.runtime.bindings,
      // Safe, value-free diagnostics: expose only variable names and status, never secret values.
      diagnostics: {
        errors: diag.errors,
        warnings: diag.warnings,
        variables: diag.variables.map(({ name, status, requiredInProduction, scope }) => ({
          name,
          status,
          requiredInProduction,
          scope,
        })),
      },
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/api/v1/plans', (c) => {
    return c.json({ plans: Object.values(SUBSCRIPTION_PLANS) });
  });

  app.route('/api/v1/auth', createAuthRoutes(resolvePiClient));
  app.route('/api/v1/merchants', createMerchantsRoutes(resolvePiClient, options?.a2uFetch));
  app.route('/api/v1/commerce', createCommerceRoutes());
  app.route('/api/v1/payments', createPaymentsRoutes(resolvePiClient));
  app.route('/api/v1/trust', createTrustRoutes());
  app.route('/api/v1/admin', createAdminRoutes(resolvePiClient, options?.a2uFetch));
  app.route('/api/v1/ai', createAiRoutes(options?.aiAdapter));
  app.use('/api/v1/support/submit', supportSubmitLimiter);
  app.route('/api/v1/support', createSupportRoutes());
  app.route('/api/v1/admin/support-tickets', createSupportAdminRoutes());

  // Cloudflare R2 archive download handler
  app.get('/downloads/:filename', async (c) => {
    const allowedFiles = new Set([
      'PI-TRADE-CONNECT-COMPLETE.zip',
      'PI-TRADE-CONNECT-WOOCOMMERCE-PLUGIN.zip',
    ]);

    const filename = c.req.param('filename');

    if (!allowedFiles.has(filename)) {
      return c.json({ error: 'FILE_NOT_FOUND' }, 404);
    }

    if (!c.env.STORAGE_BUCKET) {
      return c.json(
        {
          error: 'R2_STORAGE_NOT_CONFIGURED',
          message: `Bind Cloudflare R2 bucket STORAGE_BUCKET and upload ${filename} to serve deliverables from edge storage.`,
        },
        404
      );
    }

    const obj = await c.env.STORAGE_BUCKET.get(filename);

    if (!obj) {
      return c.json(
        {
          error: 'ARCHIVE_NOT_IN_R2',
          message: `Object ${filename} has not been uploaded to R2 bucket STORAGE_BUCKET yet.`,
        },
        404
      );
    }

    const headers = new Headers();
    obj.writeHttpMetadata(headers);
    headers.set('Content-Type', 'application/zip');
    headers.set('Content-Disposition', `attachment; filename="${filename}"`);

    return new Response(obj.body, { status: 200, headers });
  });

  // Explicit JSON 404 for unmatched /api/* routes.
  app.all('/api/*', (c) => {
    return c.json(
      {
        error: 'API_ENDPOINT_NOT_FOUND',
        message: `API endpoint ${c.req.method} ${c.req.path} does not exist.`,
        requestId: c.get('requestId'),
      },
      404
    );
  });

  // Pi Network domain ownership verification (/validation-key.txt):
  // Serves the dedicated Mainnet verification key on pi-trade-connect.site (or mainnet runtime)
  // while preserving Testnet static ASSETS (public/validation-key.txt) untouched.
  app.get('/validation-key.txt', async (c) => {
    const reqHost = new URL(c.req.url).hostname.toLowerCase();
    const cfg = c.get('runtimeConfig');
    if (
      reqHost === 'pi-trade-connect.site' ||
      reqHost === 'www.pi-trade-connect.site' ||
      cfg.piNetworkMode === 'mainnet'
    ) {
      return c.text(
        'cc75dc072a84b54da9866462b17663563cc2d6428089987cb163094d4c1a535f8908d1117c73813d5742a39d54d57b9927c9d4159e0acef36e189e5a4c9285d6',
        200,
        {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        }
      );
    }

    if (c.env.ASSETS) {
      return c.env.ASSETS.fetch(c.req.raw);
    }

    return c.json({ error: 'ASSETS_BINDING_MISSING' }, 404);
  });

  // Static Frontend SPA assets fallback via Workers [assets] binding.
  app.all('*', async (c) => {
    if (c.env.ASSETS) {
      return c.env.ASSETS.fetch(c.req.raw);
    }

    return c.json({ error: 'ASSETS_BINDING_MISSING' }, 404);
  });

  app.onError((err, c) => {
    const cfg = c.get('runtimeConfig');
    const requestId = c.get('requestId');

    logStructured('error', 'unhandled_worker_error', {
      requestId,
      path: c.req.path,
      method: c.req.method,
      message: err.message,
    });

    if (isMissingSchemaError(err)) {
      return c.json(
        {
          error: 'DATABASE_MIGRATION_REQUIRED',
          requestId,
          message:
            'Database schema migrations are pending on this environment. Run Cloudflare D1 migrations to restore full functionality.',
        },
        503
      );
    }

    if (err.message.includes('CREDENTIAL_ENCRYPTION_KEY_REQUIRED')) {
      return c.json(
        {
          error: 'SECURITY_CONFIGURATION_INCOMPLETE',
          requestId,
          message: 'Server credential encryption configuration is incomplete.',
        },
        503
      );
    }

    return c.json(
      {
        error: 'INTERNAL_SERVER_ERROR',
        requestId,
        message: cfg?.isProduction ? 'An unexpected error occurred' : err.message,
      },
      500
    );
  });

  return app;
}

const workerApp = createWorkerApp();

/**
 * Cloudflare Workers Cron Trigger maintenance handler:
 * - Expires stale PENDING payments older than expires_at
 * - Purges expired sessions and WebAuthn challenges
 * - Retries failed outbound merchant webhooks up to 3 attempts
 */
export async function runScheduledMaintenance(env: WorkerEnv): Promise<{
  expiredPayments: number;
  releasedReservations: number;
  purgedSessions: number;
  purgedChallenges: number;
  purgedResetTokens: number;
  retriedWebhooks: number;
}> {
  const db = env.DB;
  const cfg = loadWorkerConfig(env);
  const { effectiveMode } = await resolveEffectivePiMode(cfg, db);
  cfg.piNetworkMode = effectiveMode;

  const [
    expPayRes,
    expSesRes,
    expChalRes,
    expResetRes,
    failedWebhooksRes,
  ] = await Promise.all([
    db
      .prepare(
        "UPDATE payments SET status = 'EXPIRED', updated_at = datetime('now') WHERE status = 'PENDING' AND datetime(expires_at) < datetime('now')"
      )
      .run(),

    db
      .prepare("DELETE FROM sessions WHERE datetime(expires_at) <= datetime('now')")
      .run(),

    db
      .prepare("DELETE FROM webauthn_challenges WHERE datetime(expires_at) <= datetime('now')")
      .run(),

    db
      .prepare(
        "DELETE FROM password_reset_tokens WHERE datetime(expires_at) <= datetime('now') OR used_at IS NOT NULL"
      )
      .run()
      .catch(() => ({ meta: { changes: 0 } })),

    db
      .prepare(
        `SELECT we.id, we.webhook_endpoint_id, we.event_type, we.payload_json, we.attempts,
                wp.merchant_id, wp.url, wp.signing_secret_enc
         FROM webhook_events we
         JOIN webhook_endpoints wp ON wp.id = we.webhook_endpoint_id
         WHERE we.delivery_status = 'FAILED' AND we.attempts < 3 AND wp.is_active = 1
         ORDER BY we.created_at ASC
         LIMIT 20`
      )
      .all<{
        id: string;
        webhook_endpoint_id: string;
        event_type: string;
        payload_json: string;
        attempts: number;
        merchant_id: string;
        url: string;
        signing_secret_enc?: string | null;
      }>(),
  ]);

  let retriedWebhooks = 0;

  for (const row of failedWebhooksRes.results || []) {
    try {
      const endpointSecret =
        (row.signing_secret_enc
          ? await decryptSecretAsync(
              row.signing_secret_enc,
              env as unknown as Record<string, unknown>
            )
          : null) || cfg.webhookSigningSecret;

      const ts = Math.floor(Date.now() / 1000);
      const rawBody = row.payload_json;
      const signature = await signHmacPayloadAsync(endpointSecret, ts, rawBody);

      const result = await deliverSingleWebhook(
        db,
        {
          eventId: row.id,
          endpointId: row.webhook_endpoint_id,
          merchantId: row.merchant_id,
          eventType: row.event_type,
          url: row.url,
          rawBody,
          timestampSec: ts,
          signature,
        },
        cfg.isProduction,
        row.attempts
      );

      if (result.status === 'DELIVERED') {
        retriedWebhooks += 1;
      }
    } catch (err) {
      const errText = err instanceof Error ? err.message : 'Webhook retry error';

      await db
        .prepare('UPDATE webhook_events SET attempts = attempts + 1, last_error = ? WHERE id = ?')
        .bind(errText.slice(0, 500), row.id)
        .run();
    }
  }

  let releasedReservations = 0;
  try {
    const expiredHolds = await db
      .prepare(
        `SELECT ir.id, ir.product_id, ir.quantity, ir.order_id
         FROM inventory_reservations ir
         LEFT JOIN payments p ON p.order_id = ir.order_id
         WHERE ir.status = 'RESERVED'
           AND (datetime(ir.expires_at) <= datetime('now') OR p.status = 'EXPIRED')
         LIMIT 50`
      )
      .all<{ id: string; product_id: string; quantity: number; order_id: string }>();

    for (const hold of expiredHolds.results || []) {
      const releaseRes = await db
        .prepare(
          `UPDATE inventory_reservations
           SET status = 'EXPIRED', updated_at = datetime('now')
           WHERE id = ? AND status = 'RESERVED'`
        )
        .bind(hold.id)
        .run();
      if ((releaseRes.meta.changes || 0) > 0) {
        await db.batch([
          db
            .prepare(
              `UPDATE inventory
               SET quantity_available = quantity_available + ?,
                   reserved_quantity = MAX(0, reserved_quantity - ?),
                   updated_at = datetime('now')
               WHERE product_id = ?`
            )
            .bind(hold.quantity, hold.quantity, hold.product_id),
          db
            .prepare(
              `UPDATE orders
               SET status = CASE WHEN status IN ('AWAITING_PAYMENT', 'PENDING') THEN 'CANCELLED' ELSE status END,
                   lifecycle_stage = CASE WHEN lifecycle_stage IN ('CREATED', 'AWAITING_PAYMENT') THEN 'CANCELLED' ELSE lifecycle_stage END,
                   cancelled_reason = CASE WHEN status IN ('AWAITING_PAYMENT', 'PENDING') THEN 'Inventory reservation expired before payment completion' ELSE cancelled_reason END,
                   updated_at = datetime('now')
               WHERE id = ?`
            )
            .bind(hold.order_id),
        ]);
        releasedReservations += 1;
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err ?? '');
    if (!/no such table|no such column/i.test(msg)) {
      throw err;
    }
  }

  return {
    expiredPayments: expPayRes.meta.changes || 0,
    releasedReservations,
    purgedSessions: expSesRes.meta.changes || 0,
    purgedChallenges: expChalRes.meta.changes || 0,
    purgedResetTokens: expResetRes.meta.changes || 0,
    retriedWebhooks,
  };
}

export default {
  fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext) {
    return workerApp.fetch(request, env, ctx);
  },

  async scheduled(_controller: ScheduledController, env: WorkerEnv, ctx: ExecutionContext) {
    ctx.waitUntil(
      runScheduledMaintenance(env).then((summary) => {
        logStructured('info', 'cron_maintenance_completed', summary);
      })
    );
  },

  async queue(batch: MessageBatch<WebhookQueueMessage>, env: WorkerEnv) {
    const cfg = loadWorkerConfig(env);

    for (const message of batch.messages) {
      const result = await deliverSingleWebhook(env.DB, message.body, cfg.isProduction, 0);

      if (result.status === 'DELIVERED') {
        message.ack();
      } else {
        message.retry();
      }
    }
  },
};
