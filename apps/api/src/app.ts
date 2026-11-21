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

export interface AppBuildOptions {
  db?: Database.Database;
  piClient?: PiNetworkClient;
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
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", "'unsafe-inline'", 'https://sdk.minepi.com'],
          styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
          fontSrc: ["'self'", 'https://fonts.gstatic.com'],
          imgSrc: ["'self'", 'data:', 'blob:'],
          connectSrc: ["'self'", 'https://api.minepi.com', 'https://sdk.minepi.com'],
          frameAncestors: ["'self'"],
        },
      },
      crossOriginEmbedderPolicy: false,
    })
  );

  app.use((_req, res, next) => {
    res.setHeader('Permissions-Policy', 'camera=(self), geolocation=(), microphone=(), payment=(self)');
    next();
  });

  const allowedOrigins = (process.env.ALLOWED_ORIGINS || 'http://localhost:3000')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin || allowedOrigins.includes(origin) || process.env.NODE_ENV !== 'production') {
          callback(null, true);
        } else {
          callback(new Error('Origin not allowed by CORS policy'));
        }
      },
      credentials: true,
    })
  );

  if (process.env.NODE_ENV === 'production') {
    const missingProdSecrets = ['COOKIE_SECRET', 'WEBHOOK_SIGNING_SECRET'].filter((k) => !process.env[k]);
    if (missingProdSecrets.length > 0) {
      logStructured('warn', 'production_secret_defaults_active', {
        missingEnvVars: missingProdSecrets,
        message: 'Set explicit strong random secrets in production environment.',
      });
    }
  }

  app.use(cookieParser(process.env.COOKIE_SECRET || 'ptc-dev-cookie-secret'));
  app.use(express.json({ limit: '512kb' }));
  app.use(attachAuthMiddleware(db));

  const apiLimiter = createRateLimiter({ windowMs: 60 * 1000, maxRequests: 180, keyPrefix: 'api' });
  const paymentMutationLimiter = createRateLimiter({ windowMs: 60 * 1000, maxRequests: 60, keyPrefix: 'pay_mut' });
  app.use('/api', apiNoStoreMiddleware, apiLimiter);
  app.use('/api/v1/payments/create', paymentMutationLimiter);
  app.use('/api/v1/payments/approve', paymentMutationLimiter);
  app.use('/api/v1/payments/complete', paymentMutationLimiter);
  app.use('/api/v1/payments/:piPaymentId/reconcile', paymentMutationLimiter);
  app.use('/api/v1/payments/disputes', paymentMutationLimiter);
  app.use('/api/v1/payments/refunds', paymentMutationLimiter);

  app.get('/api/v1/health', (_req, res) => {
    const dbCheck = db.prepare('SELECT 1 as ok').get() as { ok: number };
    const modeRow = db.prepare("SELECT value FROM system_settings WHERE key = 'pi_network_mode'").get() as { value: string } | undefined;
    const hvRow = db.prepare("SELECT value FROM system_settings WHERE key = 'high_value_payments_enabled'").get() as { value: string } | undefined;
    const a2uRow = db.prepare("SELECT value FROM system_settings WHERE key = 'custodial_a2u_payouts_enabled'").get() as { value: string } | undefined;

    res.json({
      status: dbCheck.ok === 1 ? 'healthy' : 'degraded',
      service: 'pi-trade-connect-api',
      version: '1.0.1',
      piNetworkMode: modeRow?.value || piClient.getMode(),
      sandboxHarnessActive: piClient.isSandboxHarnessActive(),
      highValuePaymentsEnabled: hvRow?.value === 'true',
      custodialA2uPayoutsEnabled: a2uRow?.value === 'true',
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/api/v1/plans', (_req, res) => {
    res.json({ plans: Object.values(SUBSCRIPTION_PLANS) });
  });

  app.use('/api/v1/auth', createAuthRouter(db, piClient));
  app.use('/api/v1/merchants', createMerchantsRouter(db));
  app.use('/api/v1/commerce', createCommerceRouter(db));
  app.use('/api/v1/payments', createPaymentsRouter(db, piClient));
  app.use('/api/v1/admin', createAdminRouter(db));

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

  // Safe JSON error handler (never leaks stack traces in production)
  app.use((err: Error, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    logStructured('error', 'unhandled_api_error', {
      requestId: req.requestId,
      path: req.path,
      method: req.method,
      message: err.message,
    });
    res.status(500).json({
      error: 'INTERNAL_SERVER_ERROR',
      requestId: req.requestId,
      message: process.env.NODE_ENV === 'production' ? 'An unexpected error occurred' : err.message,
    });
  });

  return { app, db };
}
