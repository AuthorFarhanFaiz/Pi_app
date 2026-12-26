import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkerEnv } from '../../apps/worker/src/types.ts';
import { createSupportRoutes } from '../../apps/worker/src/routes/support.ts';

function makeEnv() {
  const inserted: unknown[][] = [];
  const run = vi.fn(async () => ({ success: true, meta: { changes: 1 } }));
  const prepare = vi.fn((sql: string) => ({
    bind: (...values: unknown[]) => {
      inserted.push([sql, ...values]);
      return { run };
    },
  }));
  const env = {
    DB: { prepare } as unknown as D1Database,
    SUPPORT_EMAIL: 'support@pi-trade-connect.site',
    EMAIL_FROM: 'TRADE CONNECT PI <no-reply@pi-trade-connect.site>',
    RESEND_API_KEY: 'test_resend_key',
  } as unknown as WorkerEnv;
  return { env, inserted, prepare, run };
}

const validPayload = {
  name: 'Test Customer',
  email: 'customer@example.com',
  topic: 'General Support',
  message: 'I need help with my account setup.',
  orderReference: 'ORD-123',
  environment: 'Testnet',
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('support ticket intake', () => {
  it('stores a ticket and sends support notification plus customer acknowledgement', async () => {
    const { env, inserted, run } = makeEnv();
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: 'email_test_123' }), { status: 200 })
    );
    vi.stubGlobal('fetch', fetchMock);

    const response = await createSupportRoutes().request('/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(validPayload),
    }, env);
    const body = await response.json() as { ticketId: string; status: string };

    expect(response.status).toBe(201);
    expect(body.ticketId).toMatch(/^TCP-\\d{8}-[A-F0-9]{8}$/);
    expect(body.status).toBe('OPEN');
    expect(inserted).toHaveLength(1);
    expect(String(inserted[0][0])).toContain('INSERT INTO support_tickets');
    expect(run).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const supportMail = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body));
    const customerMail = JSON.parse(String((fetchMock.mock.calls[1][1] as RequestInit).body));
    expect(supportMail.to).toEqual(['support@pi-trade-connect.site']);
    expect(supportMail.reply_to).toBe('customer@example.com');
    expect(supportMail.subject).toContain(body.ticketId);
    expect(customerMail.to).toEqual(['customer@example.com']);
    expect(customerMail.reply_to).toBe('support@pi-trade-connect.site');
    expect(customerMail.subject).toContain(body.ticketId);
  });

  it('rejects malformed requests before database writes or email delivery', async () => {
    const { env, inserted } = makeEnv();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const response = await createSupportRoutes().request('/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...validPayload, email: 'not-an-email' }),
    }, env);

    expect(response.status).toBe(400);
    expect(inserted).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('quietly discards honeypot submissions without storing or emailing them', async () => {
    const { env, inserted } = makeEnv();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const response = await createSupportRoutes().request('/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...validPayload, website: 'spam.example' }),
    }, env);
    const body = await response.json() as { ticketId: string; status: string };

    expect(response.status).toBe(200);
    expect(body).toEqual({ ticketId: 'received', status: 'OPEN' });
    expect(inserted).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not report success when the support notification cannot be delivered', async () => {
    const { env, inserted } = makeEnv();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('provider failure', { status: 503 })));

    const response = await createSupportRoutes().request('/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(validPayload),
    }, env);
    const body = await response.json() as { error: string };

    expect(response.status).toBe(502);
    expect(body.error).toBe('RESEND_DELIVERY_FAILED:503');
    expect(inserted).toHaveLength(1);
  });
});
