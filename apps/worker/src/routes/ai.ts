import { Hono } from 'hono';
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
import { hmacSha256HexAsync, timingSafeStringEqualAsync } from '../crypto.ts';
import { requireAuth } from '../security.ts';
import type { WorkerEnv, WorkerVariables } from '../types.ts';

function createD1Executor(db: D1Database): AiDbExecutor {
  return {
    async queryAll<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
      const res = await db.prepare(sql).bind(...params).all<T>();
      return res.results || [];
    },
    async queryOne<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | null> {
      return db.prepare(sql).bind(...params).first<T>();
    },
    async execute(sql: string, params: unknown[] = []): Promise<void> {
      await db.prepare(sql).bind(...params).run();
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

export function createAiRoutes(aiAdapterOverride?: AiProviderAdapter) {
  const app = new Hono<{ Bindings: WorkerEnv; Variables: WorkerVariables }>();

  const getService = (env: WorkerEnv): TradeConnectAiService => {
    if (aiAdapterOverride) {
      return new TradeConnectAiService(aiAdapterOverride);
    }
    const cfg = resolveAiGatewayConfig(env as Record<string, unknown>);
    return new TradeConnectAiService(createAiProviderAdapter(cfg));
  };

  const getCaller = (c: { get: (k: 'auth') => WorkerVariables['auth'] }): AiCallerIdentity => {
    const auth = c.get('auth');
    if (!auth) {
      return { authenticated: false, role: 'GUEST' };
    }
    return {
      authenticated: true,
      userId: auth.userId,
      role: auth.role,
      fullName: auth.fullName,
      merchantId: auth.merchantId,
    };
  };

  app.get('/status', (c) => {
    const svc = getService(c.env);
    return c.json(svc.getStatus(getCaller(c)));
  });

  app.get('/knowledge', (c) => {
    const svc = getService(c.env);
    const category = c.req.query('category') || undefined;
    const query = c.req.query('q') || undefined;
    const pageContext = c.req.query('page') || undefined;
    return c.json(
      svc.getKnowledgeOverview({
        caller: getCaller(c),
        category,
        query,
        pageContext,
      })
    );
  });

  app.get('/conversations', requireAuth, async (c) => {
    const auth = c.get('auth')!;
    const svc = getService(c.env);
    const conversations = await svc.listConversations(createD1Executor(c.env.DB), auth.userId);
    return c.json({ conversations });
  });

  app.get('/conversations/:id', requireAuth, async (c) => {
    const auth = c.get('auth')!;
    const svc = getService(c.env);
    const detail = await svc.getConversationMessages(
      createD1Executor(c.env.DB),
      c.req.param('id'),
      auth.userId
    );
    if (!detail) {
      return c.json({ error: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found.' }, 404);
    }
    return c.json(detail);
  });

  app.delete('/conversations/:id', requireAuth, async (c) => {
    const auth = c.get('auth')!;
    const svc = getService(c.env);
    const deleted = await svc.deleteConversation(
      createD1Executor(c.env.DB),
      c.req.param('id'),
      auth.userId
    );
    if (!deleted) {
      return c.json({ error: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found.' }, 404);
    }
    return c.json({ deleted: true });
  });

  app.post('/chat', async (c) => {
    const auth = c.get('auth');

    // Enforce CSRF check whenever cookie-authenticated session is active
    if (auth && auth.authType === 'SESSION') {
      const csrfHeader = c.req.header('x-csrf-token') || '';
      if (!csrfHeader || !auth.csrfToken || !(await timingSafeStringEqualAsync(csrfHeader, auth.csrfToken))) {
        return c.json(
          { error: 'CSRF_VALIDATION_FAILED', message: 'Invalid or missing X-CSRF-Token header' },
          403
        );
      }
      if (auth.sessionId && csrfHeader.includes('.')) {
        const [nonce, sig] = csrfHeader.split('.');
        const sessionSecret = c.get('runtimeConfig').sessionSecret;
        const expectedSig = (await hmacSha256HexAsync(sessionSecret, `${auth.sessionId}.${nonce}`)).slice(0, 32);
        if (!sig || !(await timingSafeStringEqualAsync(sig, expectedSig))) {
          return c.json(
            { error: 'CSRF_VALIDATION_FAILED', message: 'Session CSRF signature verification failed' },
            403
          );
        }
      }
    }

    const body = await c.req.json().catch(() => null);
    const parsed = ChatSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'VALIDATION_ERROR', issues: parsed.error.issues }, 400);
    }

    const svc = getService(c.env);
    try {
      const result = await svc.chat({
        db: createD1Executor(c.env.DB),
        caller: getCaller(c),
        message: parsed.data.message,
        conversationId: parsed.data.conversationId,
        history: parsed.data.history,
        pageContext: parsed.data.pageContext,
        languageCode: parsed.data.languageCode,
      });
      return c.json(result);
    } catch (err) {
      if (err instanceof AiProviderNotConfiguredError) {
        return c.json({ error: err.code, message: err.message }, 503);
      }
      if (err instanceof AiProviderRequestError) {
        const httpStatus =
          err.status && err.status >= 400 && err.status < 600 ? (err.status as 400 | 429 | 502 | 503) : 502;
        return c.json({ error: err.code, message: err.message }, httpStatus);
      }
      if ((err as { code?: string })?.code === 'CONVERSATION_NOT_FOUND') {
        return c.json({ error: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found.' }, 404);
      }
      if (err instanceof Error && err.message === 'EMPTY_MESSAGE') {
        return c.json({ error: 'VALIDATION_ERROR', message: 'Message cannot be empty.' }, 400);
      }
      return c.json(
        {
          error: 'AI_CHAT_FAILED',
          message: err instanceof Error ? err.message : 'Unable to complete AI request.',
        },
        500
      );
    }
  });

  return app;
}
