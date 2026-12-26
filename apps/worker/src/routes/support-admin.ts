import { Hono } from 'hono';
import { z } from 'zod';
import { UserRole } from '../../../../packages/shared/src/types.ts';
import { getClientIp, requireAuth, requireRole, writeAuditLog } from '../security.ts';
import type { WorkerEnv, WorkerVariables } from '../types.ts';

const StatusSchema = z.object({
  status: z.enum(['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED']),
});

export function createSupportAdminRoutes() {
  const app = new Hono<{ Bindings: WorkerEnv; Variables: WorkerVariables }>();
  app.use('*', requireAuth, requireRole(UserRole.ADMIN, UserRole.SUPER_ADMIN));

  app.get('/', async (c) => {
    const status = c.req.query('status');
    if (status && !['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED'].includes(status)) {
      return c.json({ error: 'INVALID_STATUS_FILTER' }, 400);
    }
    const limit = Math.min(100, Math.max(1, Number(c.req.query('limit') || 50) || 50));
    const offset = Math.max(0, Number(c.req.query('offset') || 0) || 0);
    const result = status
      ? await c.env.DB.prepare(
          'SELECT id, customer_name, customer_email, topic, message, order_reference, environment, status, created_at, updated_at FROM support_tickets WHERE status = ? ORDER BY created_at DESC LIMIT ? OFFSET ?'
        ).bind(status, limit, offset).all()
      : await c.env.DB.prepare(
          'SELECT id, customer_name, customer_email, topic, message, order_reference, environment, status, created_at, updated_at FROM support_tickets ORDER BY created_at DESC LIMIT ? OFFSET ?'
        ).bind(limit, offset).all();
    return c.json({ tickets: result.results || [], limit, offset });
  });

  app.patch('/:ticketId/status', async (c) => {
    const parsed = StatusSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'VALIDATION_ERROR' }, 400);
    const ticketId = c.req.param('ticketId');
    const existing = await c.env.DB.prepare(
      'SELECT id, status FROM support_tickets WHERE id = ?'
    ).bind(ticketId).first<{ id: string; status: string }>();
    if (!existing) return c.json({ error: 'TICKET_NOT_FOUND' }, 404);
    if (existing.status === parsed.data.status) {
      return c.json({ ticketId, status: existing.status, unchanged: true });
    }
    const auth = c.get('auth')!;
    const updatedAt = new Date().toISOString();
    const update = await c.env.DB.prepare(
      'UPDATE support_tickets SET status = ?, updated_at = ? WHERE id = ? AND status = ?'
    ).bind(parsed.data.status, updatedAt, ticketId, existing.status).run();
    if ((update.meta?.changes || 0) !== 1) {
      return c.json({ error: 'TICKET_STATUS_CONFLICT', message: 'Ticket changed concurrently. Refresh and retry.' }, 409);
    }
    await writeAuditLog(c.env.DB, {
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'SUPPORT_TICKET_STATUS_UPDATED',
      entityType: 'support_ticket',
      entityId: ticketId,
      natureOfChange: `Support ticket status changed from ${existing.status} to ${parsed.data.status}`,
      metadata: { previousStatus: existing.status, newStatus: parsed.data.status },
      ipAddress: getClientIp(c.req.raw.headers),
    });
    return c.json({ ticketId, status: parsed.data.status });
  });

  return app;
}
