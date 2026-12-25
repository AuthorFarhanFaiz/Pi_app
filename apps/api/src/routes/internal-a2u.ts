import type express from 'express';
import { Router } from 'express';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import {
  PiA2uError,
  PiA2uService,
  resolveEffectivePiNetworkMode,
  sanitizeA2uErrorMessage,
  type PiA2uSdkFactory,
} from '../../../../packages/payment-core/src/pi-a2u-service.ts';
import { verifyHmacSignature } from '../../../../packages/security/src/crypto.ts';
import { loadRuntimeConfig } from '../config/env.ts';

export function createInternalA2uRouter(
  db: Database.Database,
  sdkFactory?: PiA2uSdkFactory
): Router {
  const router = Router();

  router.use((req, res, next) => {
    const cfg = loadRuntimeConfig();
    if (!cfg.piA2uNodeServiceSecret) {
      return res.status(503).json({
        error: 'A2U_EXECUTOR_NOT_CONFIGURED',
        message: 'PI_A2U_NODE_SERVICE_SECRET is not configured on the Node.js A2U executor.',
      });
    }

    const effectiveMode = resolveEffectivePiNetworkMode(db, process.env);
    if (effectiveMode === 'mainnet') {
      return res.status(403).json({
        error: 'MAINNET_A2U_FORBIDDEN',
        message: 'Testnet A2U execution is strictly blocked in Mainnet mode.',
      });
    }

    const tsHeader = req.header('x-a2u-timestamp');
    const sigHeader = req.header('x-a2u-signature');
    const rawBody =
      (req as unknown as { rawBody?: string }).rawBody ?? JSON.stringify(req.body ?? {});

    const verified = verifyHmacSignature(
      cfg.piA2uNodeServiceSecret,
      tsHeader,
      sigHeader,
      rawBody,
      300
    );
    if (!verified.valid) {
      return res.status(401).json({
        error: 'INVALID_INTERNAL_SIGNATURE',
        message: verified.reason || 'Invalid HMAC signature for internal Testnet A2U executor.',
      });
    }

    return next();
  });

  const handleServiceError = (res: express.Response, err: unknown) => {
    if (err instanceof PiA2uError) {
      return res.status(err.httpStatus).json({
        error: err.code,
        message: err.message,
        piPaymentId: err.piPaymentId ?? null,
        txid: err.txid ?? null,
      });
    }
    return res.status(502).json({
      error: 'PI_A2U_SDK_ERROR',
      message: sanitizeA2uErrorMessage(err),
    });
  };

  router.post('/create', async (req, res) => {
    const parsed = z
      .object({
        amount: z.number().positive(),
        memo: z.string().trim().min(3).max(120),
        metadata: z.record(z.string(), z.unknown()).default({}),
        uid: z.string().trim().min(4).max(128),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    }

    try {
      const service = new PiA2uService(db, { sdkFactory });
      const result = await service.sdkCreateOnly(parsed.data);
      return res.json(result);
    } catch (err) {
      return handleServiceError(res, err);
    }
  });

  router.post('/submit', async (req, res) => {
    const parsed = z
      .object({
        piPaymentId: z.string().trim().min(4).max(160),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'VALIDATION_ERROR' });
    }

    try {
      const service = new PiA2uService(db, { sdkFactory });
      const result = await service.sdkSubmitOnly(parsed.data.piPaymentId);
      return res.json(result);
    } catch (err) {
      return handleServiceError(res, err);
    }
  });

  router.post('/complete', async (req, res) => {
    const parsed = z
      .object({
        piPaymentId: z.string().trim().min(4).max(160),
        txid: z.string().trim().min(16).max(160),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'VALIDATION_ERROR' });
    }

    try {
      const service = new PiA2uService(db, { sdkFactory });
      const dto = await service.sdkCompleteOnly(parsed.data.piPaymentId, parsed.data.txid);
      return res.json({ dto });
    } catch (err) {
      return handleServiceError(res, err);
    }
  });

  router.post('/cancel', async (req, res) => {
    const parsed = z
      .object({
        piPaymentId: z.string().trim().min(4).max(160),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'VALIDATION_ERROR' });
    }

    try {
      const service = new PiA2uService(db, { sdkFactory });
      const dto = await service.sdkCancelOnly(parsed.data.piPaymentId);
      return res.json({ dto });
    } catch (err) {
      return handleServiceError(res, err);
    }
  });

  router.post('/payment', async (req, res) => {
    const parsed = z
      .object({
        piPaymentId: z.string().trim().min(4).max(160),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'VALIDATION_ERROR' });
    }

    try {
      const service = new PiA2uService(db, { sdkFactory });
      const dto = await service.sdkGetPaymentOnly(parsed.data.piPaymentId);
      return res.json({ dto });
    } catch (err) {
      return handleServiceError(res, err);
    }
  });

  router.post('/incomplete', async (_req, res) => {
    try {
      const service = new PiA2uService(db, { sdkFactory });
      const incompletePayments = await service.sdkGetIncompleteOnly();
      return res.json({ incompletePayments });
    } catch (err) {
      return handleServiceError(res, err);
    }
  });

  return router;
}
