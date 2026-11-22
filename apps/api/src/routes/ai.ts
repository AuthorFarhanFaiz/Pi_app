import { Router } from 'express';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import {
  AiProviderNotConfiguredError,
  AiProviderRequestError,
  createAiProviderAdapter,
  resolveAiGatewayConfig,
  TradeConnectAiService,
  type AiCallerIdentity,
  type AiDbExecutor,
  type AiProviderAdapter,
} from '../../../../packages/ai-core/src/index.ts';
import { hmacSha256Hex, timingSafeStringEqual } from '../../../../packages/security/src/crypto.ts';
import { getSessionSecret } from '../config/env.ts';
import { requireAuth } from '../middleware/security.ts';

function createSqliteExecutor(db: Database.Database): AiDbExecutor {
  return {
    async queryAll<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
      return db.prepare(sql).all(...params) as T[];
    },
    async queryOne<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | null> {
      return (db.prepare(sql).get(...params) as T | undefined) ?? null;
    },
    async execute(sql: string, params: unknown[] = []): Promise<void> {
      db.prepare(sql).run(...params);
    },
  };
}

const ChatSchema = z.object({
  message: z.string().min(1).max(2000),
  conversationId: z.string().min(4).max(120).optional(),
  pageContext: z.string().max(64).optional(),
  languageCode: z.string().max(16).optional(),
  history: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant']),
        content: z.string().min(1).max(2000),
      })
    )
    .max(12)
    .optional(),
});

export function createAiRouter(db: Database.Database, aiAdapterOverride?: AiProviderAdapter): Router {
  const router = Router();
  const executor = createSqliteExecutor(db);

  const getService = (): TradeConnectAiService => {
    if (aiAdapterOverride) {
      return new TradeConnectAiService(aiAdapterOverride);
    }
    const cfg = resolveAiGatewayConfig(process.env as Record<string, unknown>);
    return new TradeConnectAiService(createAiProviderAdapter(cfg));
  };

  const getCaller = (req: { auth?: Express.Request['auth'] }): AiCallerIdentity => {
    if (!req.auth) {
      return { authenticated: false, role: 'GUEST' };
    }
    return {
      authenticated: true,
      userId: req.auth.userId,
      role: req.auth.role,
      fullName: req.auth.fullName,
      merchantId: req.auth.merchantId,
    };
  };

  router.get('/status', (req, res) => {
    const svc = getService();
    return res.json(svc.getStatus(getCaller(req)));
  });

  router.get('/knowledge', (req, res) => {
    const svc = getService();
    const category = typeof req.query.category === 'string' ? req.query.category : undefined;
    const query = typeof req.query.q === 'string' ? req.query.q : undefined;
    const pageContext = typeof req.query.page === 'string' ? req.query.page : undefined;
    return res.json(
      svc.getKnowledgeOverview({
        caller: getCaller(req),
        category,
        query,
        pageContext,
      })
    );
  });

  router.get('/conversations', requireAuth, async (req, res) => {
    const svc = getService();
    const conversations = await svc.listConversations(executor, req.auth!.userId);
    return res.json({ conversations });
  });

  router.get('/conversations/:id', requireAuth, async (req, res) => {
    const svc = getService();
    const detail = await svc.getConversationMessages(
      executor,
      String(req.params.id),
      req.auth!.userId
    );
    if (!detail) {
      return res.status(404).json({ error: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found.' });
    }
    return res.json(detail);
  });

  router.delete('/conversations/:id', requireAuth, async (req, res) => {
    const svc = getService();
    const deleted = await svc.deleteConversation(executor, String(req.params.id), req.auth!.userId);
    if (!deleted) {
      return res.status(404).json({ error: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found.' });
    }
    return res.json({ deleted: true });
  });

  router.post('/chat', async (req, res) => {
    if (req.auth && req.auth.authType === 'SESSION') {
      const csrfHeader = typeof req.headers['x-csrf-token'] === 'string' ? req.headers['x-csrf-token'] : '';
      if (!csrfHeader || !req.auth.csrfToken || !timingSafeStringEqual(csrfHeader, req.auth.csrfToken)) {
        return res.status(403).json({
          error: 'CSRF_VALIDATION_FAILED',
          message: 'Invalid or missing X-CSRF-Token header',
        });
      }
      if (req.auth.sessionId && csrfHeader.includes('.')) {
        const [nonce, sig] = csrfHeader.split('.');
        const expectedSig = hmacSha256Hex(getSessionSecret(), `${req.auth.sessionId}.${nonce}`).slice(0, 32);
        if (!sig || !timingSafeStringEqual(sig, expectedSig)) {
          return res.status(403).json({
            error: 'CSRF_VALIDATION_FAILED',
            message: 'Session CSRF signature verification failed',
          });
        }
      }
    }

    const parsed = ChatSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
    }

    const svc = getService();
    try {
      const result = await svc.chat({
        db: executor,
        caller: getCaller(req),
        message: parsed.data.message,
        conversationId: parsed.data.conversationId,
        history: parsed.data.history,
        pageContext: parsed.data.pageContext,
        languageCode: parsed.data.languageCode,
      });
      return res.json(result);
    } catch (err) {
      if (err instanceof AiProviderNotConfiguredError) {
        return res.status(503).json({ error: err.code, message: err.message });
      }
      if (err instanceof AiProviderRequestError) {
        const httpStatus = err.status && err.status >= 400 && err.status < 600 ? err.status : 502;
        return res.status(httpStatus).json({ error: err.code, message: err.message });
      }
      if ((err as { code?: string })?.code === 'CONVERSATION_NOT_FOUND') {
        return res.status(404).json({ error: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found.' });
      }
      if (err instanceof Error && err.message === 'EMPTY_MESSAGE') {
        return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Message cannot be empty.' });
      }
      return res.status(500).json({
        error: 'AI_CHAT_FAILED',
        message: err instanceof Error ? err.message : 'Unable to complete AI request.',
      });
    }
  });

  return router;
}
