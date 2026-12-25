import express, { type Express } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import path from 'node:path';
import fs from 'node:fs';
import type Database from 'better-sqlite3';
import { getDb } from '../../../packages/payment-core/src/db.ts';
import { runMigrations } from '../../../packages/payment-core/src/migrate.ts';
import { PiNetworkClient } from '../../../packages/payment-core/src/pi-network-client.ts';
import { isMissingSchemaError } from '../../../packages/security/src/crypto.ts';
import { SUBSCRIPTION_PLANS } from '../../../packages/shared/src/pi-constants.ts';
import {
  apiNoStoreMiddleware,
  attachAuthMiddleware,
  createRateLimiter,
  logStructured,
  requestIdMiddleware,
} from './middleware/security.ts';
import { createAuthRouter } from './routes/auth.ts';
import { createMerchantsRouter } from './routes/merchants.ts';
import { createCommerceRouter } from './routes/commerce.ts';
import { createPaymentsRouter } from './routes/payments.ts';
import { createAdminRouter } from './routes/admin.ts';
import { createAiRouter } from './routes/ai.ts';
import { createInternalA2uRouter } from './routes/internal-a2u.ts';
import type { PiA2uSdkFactory } from '../../../packages/payment-core/src/pi-a2u-service.ts';
import type { AiProviderAdapter } from '../../../packages/ai-core/src/providers.ts';
import { buildConfigDiagnostics, buildPublicClientConfig, loadRuntimeConfig } from './config/env.ts';

export interface AppBuildOptions {
  db?: Database.Database;
  piClient?: PiNetworkClient;
  aiAdapter?: AiProviderAdapter;
  piA2uSdkFactory?: PiA2uSdkFactory;
  apiRateLimitMax?: number;
  aiChatRateLimitMax?: number;
}

export function createApiApp(options?: AppBuildOptions): { app: Express; db: Database.Database } {
  const db = options?.db ?? getDb();
  runMigrations(db);

  const piClient = options?.piClient ?? new PiNetworkClient();
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(requestIdMiddleware);

  app.use(
    helmet({
      strictTransportSecurity: { maxAge: 31536000, includeSubDomains: false },
      xFrameOptions: false,
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
      contentSecurityPolicy: {
        directives: {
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
      },
      crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
      crossOriginEmbedderPolicy: false,
    })
  );

  app.use((_req, res, next) => {
    res.setHeader('Permissions-Policy', 'camera=(self), geolocation=(), microphone=(), payment=(self)');
    next();
  });

  const runtimeConfig = loadRuntimeConfig();
  const allowedOrigins = runtimeConfig.allowedOrigins;

  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin || allowedOrigins.includes(origin) || !runtimeConfig.isProduction) {
          callback(null, true);
        } else {
          callback(new Error('Origin not allowed by CORS policy'));
        }
      },
      credentials: true,
      allowedHeaders: [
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
    })
  );

  if (runtimeConfig.isProduction) {
    const startupDiag = buildConfigDiagnostics(
      runtimeConfig,
      db,
      process.env,
      piClient.getMode(),
      piClient.isSandboxHarnessActive()
    );
    if (!startupDiag.overallReady) {
      logStructured('warn', 'production_configuration_incomplete', {
        errors: startupDiag.errors,
        warnings: startupDiag.warnings,
      });
    }
  }

  app.use(cookieParser(runtimeConfig.cookieSecret));
  app.use(
    express.json({
      limit: '512kb',
      verify: (req, _res, buf) => {
        (req as unknown as { rawBody?: string }).rawBody = buf.toString('utf8');
      },
    })
  );
  app.use(attachAuthMiddleware(db));

  const apiLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    maxRequests: options?.apiRateLimitMax ?? 180,
    keyPrefix: 'api',
  });
  const paymentMutationLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    maxRequests: 60,
    keyPrefix: 'pay_mut',
  });
  const aiChatLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    maxRequests: options?.aiChatRateLimitMax ?? 30,
    keyPrefix: 'ai_chat',
  });

  // Apply general API rate limiter to /api/* EXCEPT /api/v1/ai/chat, which uses its own dedicated fair-usage limiter
  app.use('/api', apiNoStoreMiddleware, (req, res, next) => {
    if (req.path === '/v1/ai/chat') {
      return next();
    }
    return apiLimiter(req, res, next);
  });
  app.use('/api/v1/payments/create', paymentMutationLimiter);
  app.use('/api/v1/payments/approve', paymentMutationLimiter);
  app.use('/api/v1/payments/complete', paymentMutationLimiter);
  app.use('/api/v1/payments/:piPaymentId/reconcile', paymentMutationLimiter);
  app.use('/api/v1/payments/disputes', paymentMutationLimiter);
  app.use('/api/v1/payments/refunds', paymentMutationLimiter);
  app.use('/api/v1/ai/chat', (req, res, next) => {
    res.setHeader('X-RateLimit-Scope', 'ai-chat');
    return aiChatLimiter(req, res, next);
  });

  const hasLocalDownloadArchives = () =>
    fs.existsSync(path.resolve(process.cwd(), 'PI-TRADE-CONNECT-WOOCOMMERCE-PLUGIN.zip')) &&
    fs.existsSync(path.resolve(process.cwd(), 'PI-TRADE-CONNECT-COMPLETE.zip'));

  app.get('/api/v1/config/public', (_req, res) => {
    const cfg = loadRuntimeConfig();
    return res.json(
      buildPublicClientConfig(cfg, db, piClient.getMode(), piClient.isSandboxHarnessActive(), {
        downloadsReady: hasLocalDownloadArchives(),
        env: process.env,
      })
    );
  });

  app.get('/api/v1/health', (_req, res) => {
    const cfg = loadRuntimeConfig();
    const dbCheck = db.prepare('SELECT 1 as ok').get() as { ok: number };
    const pub = buildPublicClientConfig(cfg, db, piClient.getMode(), piClient.isSandboxHarnessActive(), {
      downloadsReady: hasLocalDownloadArchives(),
      env: process.env,
    });
    const diag = buildConfigDiagnostics(cfg, db, process.env, piClient.getMode(), piClient.isSandboxHarnessActive());

    res.json({
      status: dbCheck.ok === 1 ? 'healthy' : 'degraded',
      service: 'pi-trade-connect-api',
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
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/api/v1/plans', (_req, res) => {
    res.json({ plans: Object.values(SUBSCRIPTION_PLANS) });
  });

  app.use('/api/v1/auth', createAuthRouter(db, piClient));
  app.use('/api/v1/merchants', createMerchantsRouter(db, piClient, options?.piA2uSdkFactory));
  app.use('/api/v1/commerce', createCommerceRouter(db));
  app.use('/api/v1/payments', createPaymentsRouter(db, piClient));
  app.use('/api/v1/admin', createAdminRouter(db, piClient, options?.piA2uSdkFactory));
  app.use('/api/v1/ai', createAiRouter(db, options?.aiAdapter));
  app.use('/api/v1/internal/a2u', createInternalA2uRouter(db, options?.piA2uSdkFactory));

  // Dedicated direct download & streaming endpoint for the Official Final Submission MP4 (<24 MiB Cloud Run-safe)
  app.get('/downloads/official-submission-video.mp4', (req, res) => {
    const filename = 'TRADE_CONNECT_PI_OFFICIAL_FINAL_SUBMISSION.mp4';
    const fullPath = path.resolve(process.cwd(), 'deliverables', 'final-video', filename);
    if (!fs.existsSync(fullPath)) {
      return res.status(404).json({ error: 'DELIVERABLE_NOT_FOUND' });
    }
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Accept-Ranges', 'bytes');
    res.type('video/mp4');
    if (req.query.inline === '1') {
      return res.sendFile(fullPath);
    }
    return res.download(fullPath, filename);
  });

  // Dedicated Express-served preview page (independent of Vite/static fallback)
  app.get('/official-submission-video', (_req, res) => {
    const htmlPath = path.resolve(process.cwd(), 'public', 'final-video.html');
    if (!fs.existsSync(htmlPath)) {
      return res.status(404).json({ error: 'PREVIEW_NOT_FOUND' });
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.sendFile(htmlPath);
  });

  // Pi Network domain verification (/validation-key.txt) parity handler
  app.get('/validation-key.txt', (req, res) => {
    const host = (req.hostname || '').toLowerCase();
    const isMainnet =
      host === 'pi-trade-connect.site' ||
      host === 'www.pi-trade-connect.site' ||
      loadRuntimeConfig().piNetworkMode === 'mainnet';
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (isMainnet) {
      return res
        .status(200)
        .send(
          'cc75dc072a84b54da9866462b17663563cc2d6428089987cb163094d4c1a535f8908d1117c73813d5742a39d54d57b9927c9d4159e0acef36e189e5a4c9285d6'
        );
    }
    const testnetKeyPath = path.resolve(process.cwd(), 'public', 'validation-key.txt');
    if (!fs.existsSync(testnetKeyPath)) {
      return res.status(404).send('VALIDATION_KEY_NOT_FOUND');
    }
    return res.status(200).send(fs.readFileSync(testnetKeyPath, 'utf8'));
  });

  // Direct verified ZIP archive downloads
  app.get('/downloads/:filename', (req, res) => {
    const allowedFiles = new Set([
      'PI-TRADE-CONNECT-COMPLETE.zip',
      'PI-TRADE-CONNECT-WOOCOMMERCE-PLUGIN.zip',
    ]);
    const filename = req.params.filename;
    if (!allowedFiles.has(filename)) {
      return res.status(404).json({ error: 'FILE_NOT_FOUND' });
    }
    const fullPath = path.resolve(process.cwd(), filename);
    if (!fs.existsSync(fullPath)) {
      return res.status(404).json({
        error: 'ARCHIVE_NOT_BUILT',
        message: 'Run npm run package:zips to build downloadable archives.',
      });
    }
    return res.download(fullPath, filename);
  });

  // Read-only midpoint hackathon video & deliverables preview/download
  app.get('/downloads/midpoint-video/:filename', (req, res) => {
    const allowedAssets = new Set([
      'TRADE_CONNECT_PI_MIDPOINT_DEMO.mp4',
      'TRADE_CONNECT_PI_THUMBNAIL.png',
      'TRADE_CONNECT_PI_THUMBNAIL.jpg',
      'TRADE_CONNECT_PI_MIDPOINT_DEMO.srt',
      'NARRATION_AND_STORYBOARD.md',
    ]);
    const filename = req.params.filename;
    if (!allowedAssets.has(filename)) {
      return res.status(404).json({ error: 'FILE_NOT_FOUND' });
    }
    const fullPath = path.resolve(process.cwd(), 'deliverables', 'midpoint-video', filename);
    if (!fs.existsSync(fullPath)) {
      return res.status(404).json({ error: 'DELIVERABLE_NOT_FOUND' });
    }
    if (req.query.download === '1') {
      return res.download(fullPath, filename);
    }
    return res.sendFile(fullPath);
  });

  // Read-only final submission video production kit preview/download
  app.get('/downloads/final-video/:filename', (req, res) => {
    const allowedAssets = new Set([
      'TRADE_CONNECT_PI_OFFICIAL_FINAL_SUBMISSION.mp4',
      'TRADE_CONNECT_PI_FINAL_VIDEO_KIT.zip',
      'TRADE_CONNECT_PI_FINAL_SUBMISSION.mp4',
      'TRADE_CONNECT_PI_FINAL_THUMBNAIL.png',
      'TRADE_CONNECT_PI_FINAL_THUMBNAIL.jpg',
      'TRADE_CONNECT_PI_FINAL_DEMO.srt',
      'NARRATION_AND_STORYBOARD.md',
      'render-final-video.sh',
    ]);
    const filename = req.params.filename;
    if (!allowedAssets.has(filename)) {
      return res.status(404).json({ error: 'FILE_NOT_FOUND' });
    }
    const fullPath = path.resolve(process.cwd(), 'deliverables', 'final-video', filename);
    if (!fs.existsSync(fullPath)) {
      return res.status(404).json({ error: 'DELIVERABLE_NOT_FOUND' });
    }
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Cache-Control', 'no-store');
    if (req.query.download === '1' || filename.endsWith('.zip') || filename.endsWith('.sh')) {
      return res.download(fullPath, filename);
    }
    return res.sendFile(fullPath);
  });

  app.get('/downloads/final-video/clips/:filename', (req, res) => {
    const allowedClips = new Set([
      '01_opening_bg.mp4',
      '07_closing_bg.mp4',
      'opening_bg.png',
      'closing_bg.png',
    ]);
    const filename = req.params.filename;
    if (!allowedClips.has(filename)) {
      return res.status(404).json({ error: 'FILE_NOT_FOUND' });
    }
    const fullPath = path.resolve(process.cwd(), 'deliverables', 'final-video', 'clips', filename);
    if (!fs.existsSync(fullPath)) {
      return res.status(404).json({ error: 'DELIVERABLE_NOT_FOUND' });
    }
    if (req.query.download === '1') {
      return res.download(fullPath, filename);
    }
    return res.sendFile(fullPath);
  });

  // Explicit JSON 404 fallback for unmatched /api routes (never serve SPA HTML for API requests)
  app.use('/api', (req, res) => {
    res.status(404).json({
      error: 'API_ENDPOINT_NOT_FOUND',
      message: `API endpoint ${req.method} ${req.originalUrl} does not exist.`,
      requestId: req.requestId,
    });
  });

  // Safe JSON error handler (never leaks stack traces in production)
  app.use((err: Error, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    logStructured('error', 'unhandled_api_error', {
      requestId: req.requestId,
      path: req.path,
      method: req.method,
      message: err.message,
    });
    if (isMissingSchemaError(err)) {
      return res.status(503).json({
        error: 'DATABASE_MIGRATION_REQUIRED',
        requestId: req.requestId,
        message:
          'Database schema update (migration 0011) is pending on this environment. Run database migrations to restore full functionality.',
      });
    }
    if (err.message.includes('CREDENTIAL_ENCRYPTION_KEY_REQUIRED')) {
      return res.status(503).json({
        error: 'SECURITY_CONFIGURATION_INCOMPLETE',
        requestId: req.requestId,
        message: 'Server credential encryption configuration is incomplete.',
      });
    }
    res.status(500).json({
      error: 'INTERNAL_SERVER_ERROR',
      requestId: req.requestId,
      message: process.env.NODE_ENV === 'production' ? 'An unexpected error occurred' : err.message,
    });
  });

  return { app, db };
}
